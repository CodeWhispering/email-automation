import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnTestServer } from './helpers/spawn-server.js';

const script = fileURLToPath(new URL('./helpers/test-server.mjs', import.meta.url));
const csv = readFileSync(new URL('../public/exemplos/clientes.csv', import.meta.url), 'utf8');
const draft = { name: 'Boletos', subject: '{nome}, seu boleto', body: 'Olá {nome}! Valor: R$ {valor}. Empresa: {empresa|sua empresa}.', csv, attachmentColumn: 'anexo', rate: 600 };

async function waitFor(check, timeout = 8000) {
  const start = Date.now();
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error('tempo esgotado');
    await new Promise((r) => setTimeout(r, 40));
  }
}

describe('API', () => {
  let srv;
  let caixa;
  const api = (path, { method = 'GET', body, headers = {} } = {}) =>
    fetch(srv.base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, headers: r.headers, body: r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text() }));
  const inbox = (clear = false) => fetch(caixa, { method: clear ? 'POST' : 'GET' }).then((r) => r.json());

  beforeAll(async () => {
    srv = await spawnTestServer(script);
    caixa = /CAIXA=(\S+)/.exec(srv.output)[1];
  });
  afterAll(() => srv?.stop());

  it('configuração sem a senha e teste de conexão', async () => {
    const r = await api('/api/config');
    expect(r.body).toMatchObject({ smtp: { configured: true, host: '127.0.0.1', from: 'Loja Teste <loja@remessa.test>', user: 'te•••' }, unsubscribe: true, attachmentsDir: 'exemplos/anexos' });
    expect(JSON.stringify(r.body)).not.toContain('senha-de-teste');
    expect((await api('/api/config/verify', { method: 'POST' })).body).toEqual({ ok: true, message: expect.stringMatching(/^Conectou em 127\.0\.0\.1:\d+ e o servidor aceitou o login\.$/) });
  });

  it('prévia: destinatários, linhas de fora, anexo e a mensagem de cada um', async () => {
    const { body } = await api('/api/preview', { method: 'POST', body: { ...draft, index: 3 } });
    expect(body).toMatchObject({ errors: {}, rows: 14, recipients: 12, skippedCount: 2, emailColumn: 'email', attachmentColumn: 'anexo', index: 3 });
    expect(body.skipped.map((s) => s.line)).toEqual([7, 10]);
    expect(body.preview).toMatchObject({ to: 'diego.rocha@example.com', subject: 'Diego Rocha, seu boleto', attachment: { name: 'boleto-diego-rocha.pdf' } });
    expect(body.preview.text).toContain('Empresa: sua empresa.');
    expect(body.preview.text).toMatch(/Descadastre-se: http:\/\/127\.0\.0\.1:\d+\/descadastrar\?e=/);
    const bad = await api('/api/preview', { method: 'POST', body: { ...draft, subject: 'Oi {nmoe}' } });
    expect(bad.body.errors).toEqual({ subject: 'Campo que não existe na planilha: {nmoe} (não seria {nome}?).' });
  });

  it('envio de teste vai só para o endereço de teste, com [TESTE] e o anexo', async () => {
    await inbox(true);
    expect((await api('/api/test', { method: 'POST', body: { ...draft, to: 'eu' } })).body.error.details).toEqual({ to: 'Digite o e-mail que vai receber o teste.' });
    const r = await api('/api/test', { method: 'POST', body: { ...draft, index: 1, to: 'eu@loja.test' } });
    expect(r.body).toMatchObject({ ok: true, message: 'Teste enviado para eu@loja.test com os dados de bruno.lima@example.com.' });
    const got = await inbox();
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ to: ['eu@loja.test'], subject: '[TESTE] Bruno Lima, seu boleto', attachments: [{ filename: 'boleto-bruno-lima.pdf' }] });
  });

  it('cria o envio, entrega, registra e exporta o registro', async () => {
    await inbox(true);
    const invalid = await api('/api/campaigns', { method: 'POST', body: { ...draft, name: '', rate: 9999 } });
    expect(invalid.status).toBe(422);
    expect(invalid.body.error.details).toEqual({ name: 'Dê um nome ao envio (só você vê).', rate: 'Envios por minuto: de 1 a 600.' });
    const r = await api('/api/campaigns', { method: 'POST', body: draft });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'enviando', counts: { total: 12 } });
    const id = r.body.id;
    const done = await waitFor(async () => {
      const c = (await api(`/api/campaigns/${id}`)).body;
      return c.status === 'concluido' && c;
    });
    expect(done.counts).toMatchObject({ enviado: 11, falhou: 1, ignorado: 0 });
    expect(await inbox()).toHaveLength(11);
    const failed = (await api(`/api/campaigns/${id}/messages?status=falhou`)).body.messages;
    expect(failed).toEqual([expect.objectContaining({ email: 'gabriela@inexistente.test', line: 8, error: expect.stringMatching(/550/) })]);
    const csvLog = await api(`/api/campaigns/${id}/registro.csv`);
    expect(csvLog.headers.get('content-disposition')).toBe(`attachment; filename="envio-${id}-registro.csv"`);
    const lines = csvLog.body.replace(/^﻿/, '').trim().split('\r\n');
    expect(lines[0]).toBe('Linha;E-mail;Situação;Tentativas;Enviado em;Detalhe;ID da mensagem');
    expect(lines).toHaveLength(15); // 12 + 2 fora da lista + cabeçalho
    expect(lines[6]).toBe('7;fabio.nunes@gmail;Fora da lista;0;;Endereço inválido.;');
    expect((await api(`/api/campaigns/${id}/pause`, { method: 'POST' })).body.error.message).toBe('Não dá para fazer isso com um envio "concluido".');
    expect((await api('/api/campaigns/abc/messages')).status).toBe(404);
    expect((await api(`/api/campaigns/${id}/messages?status=xyz`)).status).toBe(400);
  });

  it('descadastro pelo link: página, confirmação, um clique do Gmail e link adulterado', async () => {
    const pv = (await api('/api/preview', { method: 'POST', body: { ...draft, index: 0 } })).body.preview;
    const link = /Descadastre-se: (\S+)/.exec(pv.text)[1];
    const path = link.replace(/^http:\/\/[^/]+/, '');
    const page = await api(path);
    expect(page.status).toBe(200);
    expect(page.body).toContain('Não quer mais receber os e-mails de <strong>Loja Teste</strong> em <strong>ana.souza@example.com</strong>?');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    // Abrir o link não descadastra (antivírus e prévias de e-mail abrem links sozinhos).
    expect((await api('/api/unsubscribes')).body.unsubscribes).toEqual([]);
    const post = await fetch(srv.base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
    expect(await post.text()).toContain('foi descadastrado');
    // A Ana já saiu da lista: o primeiro agora é o Bruno.
    const pv2 = (await api('/api/preview', { method: 'POST', body: { ...draft, index: 0 } })).body.preview;
    expect(pv2.to).toBe('bruno.lima@example.com');
    const path2 = /Descadastre-se: (\S+)/.exec(pv2.text)[1].replace(/^http:\/\/[^/]+/, '');
    await fetch(srv.base + path2, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
    expect((await api('/api/unsubscribes')).body.unsubscribes.map((u) => [u.email, u.source])).toEqual([
      ['bruno.lima@example.com', 'um-clique'],
      ['ana.souza@example.com', 'link'],
    ]);
    const tampered = await api(path.replace(/e=[^&]+/, `e=${Buffer.from('outra@pessoa.com').toString('base64url')}`));
    expect(tampered.status).toBe(400);
    expect(tampered.body).toContain('não é válido');
    // Quem saiu fica fora dos próximos envios.
    const after = (await api('/api/preview', { method: 'POST', body: draft })).body;
    expect(after.recipients).toBe(10);
    expect(after.skipped.filter((s) => /Descadastrado/.test(s.reason)).map((s) => s.email)).toEqual(['ana.souza@example.com', 'bruno.lima@example.com']);
  });

  it('descadastro manual, volta a receber e exportação', async () => {
    expect((await api('/api/unsubscribes', { method: 'POST', body: { email: 'x' } })).body.error.details).toEqual({ email: 'Falta o @.' });
    expect((await api('/api/unsubscribes', { method: 'POST', body: { email: 'Carla@Caixa-Cheia.test' } })).status).toBe(201);
    expect((await api(`/api/unsubscribes/${encodeURIComponent('bruno.lima@example.com')}`, { method: 'DELETE' })).status).toBe(204);
    expect((await api('/api/unsubscribes/ninguem%40x.com', { method: 'DELETE' })).status).toBe(404);
    const exp = await api('/api/unsubscribes.csv');
    expect(exp.body.replace(/^﻿/, '').split('\r\n').map((l) => l.split(';')[0])).toEqual(['E-mail', 'carla@caixa-cheia.test', 'ana.souza@example.com', '']);
  });
});

describe('API protegida e sem SMTP', () => {
  let srv;
  beforeAll(async () => {
    srv = await spawnTestServer(script, { ADMIN_KEY: 'chave-de-teste-com-16+', NO_SMTP: '1' });
  });
  afterAll(() => srv?.stop());

  it('exige a chave; sem SMTP não envia e explica o que falta', async () => {
    expect((await fetch(`${srv.base}/api/campaigns`)).status).toBe(401);
    expect((await fetch(`${srv.base}/api/campaigns`, { headers: { 'X-Api-Key': 'errada-errada-errada' } })).status).toBe(401);
    const h = { 'X-Api-Key': 'chave-de-teste-com-16+', 'Content-Type': 'application/json' };
    const r = await fetch(`${srv.base}/api/campaigns`, { method: 'POST', headers: h, body: JSON.stringify(draft) });
    expect(r.status).toBe(503);
    expect((await r.json()).error.message).toMatch(/^O SMTP não está configurado: SMTP_HOST não definido\./);
    // A prévia funciona mesmo sem SMTP (dá para montar a mensagem antes de configurar).
    const p = await fetch(`${srv.base}/api/preview`, { method: 'POST', headers: h, body: JSON.stringify(draft) }).then((x) => x.json());
    expect(p.recipients).toBe(12);
    expect((await fetch(`${srv.base}/api/health`).then((x) => x.json())).smtp).toBe(false);
  });
});
