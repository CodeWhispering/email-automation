import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { placeholders, unknownFields, render, textToHtml, buildMessage } from '../server/shared/template.js';
import { normalizeEmail, emailProblem, detectEmailColumn, detectAttachmentColumn, buildRecipients } from '../server/shared/recipients.js';
import { parseCsv } from '../server/shared/csv.js';
import { unsubscribeUrl, verifyToken, unsubscribePage } from '../server/unsubscribe.js';
import { isTemporary, describeError, smtpConfigFromEnv, publicConfig } from '../server/mailer.js';
import { createAttachments, MAX_ATTACHMENT } from '../server/attachments.js';
import { csvCell } from '../server/shared/report.js';

describe('modelo', () => {
  it('campos, texto alternativo e chaves literais', () => {
    expect(placeholders('Olá {Nome}, {empresa|sua empresa} {{não}} {nome}')).toEqual([{ name: 'Nome', fallback: undefined }, { name: 'empresa', fallback: 'sua empresa' }]);
    const r = render('Olá {NOME}! {empresa|sua empresa} · {{literal}} · {cidade}', { nome: ' Ana ', Empresa: '', Cidade: '' });
    expect(r).toEqual({ text: 'Olá Ana! sua empresa · {literal} · ', missing: ['cidade'] });
    expect(render('{Descrição}', { descricao: 'ok' }).text).toBe('ok'); // acentos e maiúsculas não importam
  });

  it('campo que não existe na planilha, com sugestão', () => {
    expect(unknownFields(['Oi {nmoe}, {valor} {xyz}'], ['nome', 'email', 'valor'])).toEqual([
      { name: 'nmoe', suggestion: 'nome' },
      { name: 'xyz', suggestion: null },
    ]);
  });

  it('HTML seguro: o que vem da planilha é escapado; negrito e links', () => {
    const html = textToHtml('Oi <script>alert(1)</script>\n**Total:** R$ 10\n\nVeja https://exemplo.com/a?b=1.');
    expect(html).toBe('<p style="margin:0 0 14px">Oi &lt;script&gt;alert(1)&lt;/script&gt;<br><strong>Total:</strong> R$ 10</p>\n<p style="margin:0 0 14px">Veja <a href="https://exemplo.com/a?b=1">https://exemplo.com/a?b=1</a>.</p>');
  });

  it('mensagem completa com rodapé de descadastro (texto e HTML)', () => {
    const m = buildMessage({ subject: '  {nome},\n seu boleto ', body: 'Olá **{nome}**' }, { nome: 'Ana' }, { unsubscribeUrl: 'https://x.test/descadastrar?e=1&t=2' });
    expect(m.subject).toBe('Ana, seu boleto');
    expect(m.text).toBe('Olá Ana\n\n--\nNão quer mais receber estes e-mails? Descadastre-se: https://x.test/descadastrar?e=1&t=2\n');
    expect(m.html).toContain('<strong>Ana</strong>');
    expect(m.html).toContain('href="https://x.test/descadastrar?e=1&amp;t=2"');
  });
});

describe('destinatários', () => {
  it('e-mails: normaliza e explica o problema', () => {
    expect(normalizeEmail(' Ana Souza <ANA@Example.COM> ')).toBe('ana@example.com');
    expect(normalizeEmail('mailto:x@y.com')).toBe('x@y.com');
    expect(['', 'ana example.com', 'anaexample.com', 'a..b@x.com', 'ana@x', 'ana@gmail.co', 'ana@gmail.com'].map(emailProblem)).toEqual([
      'E-mail vazio.',
      'E-mail com espaço no meio.',
      'Falta o @.',
      'Dois pontos seguidos.',
      'Endereço inválido.',
      'Domínio provavelmente errado: gmail.co (não seria gmail.com?).',
      null,
    ]);
  });

  it('acha as colunas de e-mail e anexo', () => {
    expect(detectEmailColumn(['Nome', 'E-mail'], [])).toBe('E-mail');
    expect(detectEmailColumn(['Nome', 'Contato'], [['a', 'a@b.com'], ['b', 'c@d.com']])).toBe('Contato');
    expect(detectAttachmentColumn(['nome', 'Anexo'])).toBe('Anexo');
  });

  it('tira inválidos, repetidos, descadastrados e anexos que não existem; avisa campo vazio', () => {
    const table = parseCsv('nome;email;empresa;anexo\nAna;ana@x.com;Padaria;a.pdf\nBia;ana@X.com;;\nCaio;caio@x;;\nDani;dani@x.com;;sumiu.pdf\nEli;eli@x.com;;\nFabi;fabi@x.com;Loja;\n');
    const r = buildRecipients(table, {
      emailColumn: 'email',
      attachmentColumn: 'anexo',
      templates: ['Oi {nome}, {empresa}', '{empresa|x}'],
      suppressed: new Set(['eli@x.com']),
      attachmentInfo: (name) => (name === 'a.pdf' ? { ok: true, size: 10 } : { ok: false, reason: 'arquivo não encontrado na pasta de anexos.' }),
    });
    expect(r.ok.map((x) => [x.email, x.attachment])).toEqual([['ana@x.com', { name: 'a.pdf', size: 10 }], ['fabi@x.com', null]]);
    expect(r.skipped.map((s) => [s.line, s.reason])).toEqual([
      [3, 'Repetido (já está na linha 2).'],
      [4, 'Endereço inválido.'],
      [5, 'Anexo "sumiu.pdf": arquivo não encontrado na pasta de anexos.'],
      [6, 'Descadastrado: pediu para não receber mais.'],
    ]);
    expect(r.warnings).toEqual([]);
    const r2 = buildRecipients(parseCsv('nome;email;empresa\nAna;ana@x.com;\n'), { emailColumn: 'email', templates: ['{empresa}'] });
    expect(r2.warnings).toEqual([{ line: 2, email: 'ana@x.com', fields: ['empresa'] }]);
  });
});

describe('descadastro', () => {
  const secret = 'segredo-de-teste-123456';
  it('link assinado: troca de e-mail ou assinatura não vale', () => {
    const url = new URL(unsubscribeUrl('https://envios.loja.test/', secret, 'ana@x.com'));
    expect(url.origin + url.pathname).toBe('https://envios.loja.test/descadastrar');
    const e = url.searchParams.get('e');
    const t = url.searchParams.get('t');
    expect(verifyToken(secret, e, t)).toBe('ana@x.com');
    expect(verifyToken(secret, Buffer.from('bia@x.com').toString('base64url'), t)).toBe(null);
    expect(verifyToken('outro-segredo-qualquer', e, t)).toBe(null);
    expect(verifyToken(secret, e, `${t.slice(0, -1)}x`)).toBe(null);
    expect(verifyToken(secret, '%%%', t)).toBe(null);
  });

  it('página escapa o nome de quem envia', () => {
    expect(unsubscribePage({ sender: '<b>Loja</b>', email: 'a@x.com', state: 'ask', action: '/descadastrar?e=1&t=2' })).toContain('&lt;b&gt;Loja&lt;/b&gt;');
  });
});

describe('SMTP', () => {
  it('configuração do ambiente, sem mostrar a senha', () => {
    expect(smtpConfigFromEnv({}).problems).toEqual(['SMTP_HOST não definido.', 'MAIL_FROM não definido (ex.: "Loja Exemplo <contato@lojaexemplo.com.br>").']);
    const c = smtpConfigFromEnv({ SMTP_HOST: 'smtp.x.com', SMTP_PORT: '465', SMTP_USER: 'contato@loja.com', SMTP_PASS: 'segredo', MAIL_FROM: 'Loja <contato@loja.com>' });
    expect(c).toMatchObject({ configured: true, secure: true, port: 465 });
    const p = publicConfig(c);
    expect(JSON.stringify(p)).not.toContain('segredo');
    expect(p.user).toBe('co•••@loja.com');
  });

  it('erro temporário × permanente, em português', () => {
    expect(isTemporary({ responseCode: 452 })).toBe(true);
    expect(isTemporary({ responseCode: 550 })).toBe(false);
    expect(isTemporary({ code: 'ECONNRESET' })).toBe(true);
    expect(isTemporary({ code: 'EAUTH', responseCode: 535 })).toBe(false);
    expect(describeError({ code: 'EAUTH', responseCode: 535, response: '535 Bad credentials' })).toBe('Usuário ou senha do SMTP recusados. Resposta do servidor: 535 Bad credentials');
    expect(describeError({ responseCode: 421 })).toMatch(/^Recusado temporariamente \(421\); vai tentar de novo\./);
  });
});

describe('anexos', () => {
  const dir = mkdtempSync(join(tmpdir(), 'anexos-'));
  mkdirSync(join(dir, 'boletos'));
  writeFileSync(join(dir, 'boletos', 'a.pdf'), 'pdf');
  writeFileSync(join(dir, 'grande.pdf'), Buffer.alloc(MAX_ATTACHMENT + 1));
  writeFileSync(join(dir, '..', 'segredo.txt'), 'não pode');
  const a = createAttachments(dir);

  it('só dentro da pasta, com limite de tamanho', async () => {
    expect(a.info('boletos/a.pdf')).toEqual({ ok: true, size: 3 });
    expect(a.info('boletos\\a.pdf')).toEqual({ ok: true, size: 3 }); // barra do Windows
    expect(a.info('../segredo.txt')).toEqual({ ok: false, reason: 'precisa estar dentro da pasta de anexos.' });
    expect(a.info('/etc/passwd').ok).toBe(false);
    expect(a.info('nao-existe.pdf')).toEqual({ ok: false, reason: 'arquivo não encontrado na pasta de anexos.' });
    expect(a.info('grande.pdf').reason).toMatch(/maior que 10 MB/);
    expect(a.info('boletos').reason).toBe('não é um arquivo.');
    await expect(a.read('../segredo.txt')).rejects.toThrow(/fora da pasta/);
  });

  it('CSV sem abrir fórmula', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
  });
});
