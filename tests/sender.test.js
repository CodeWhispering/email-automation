import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startInbox } from '../scripts/caixa-local.mjs';
import { createStore, ValidationError, StateError } from '../server/store.js';
import { createSender, RETRY_DELAYS } from '../server/sender.js';
import { createMailer, smtpConfigFromEnv } from '../server/mailer.js';
import { createAttachments } from '../server/attachments.js';
import { unsubscribeUrl } from '../server/unsubscribe.js';

// Envios de verdade, por SMTP, para a caixa local; o relógio é controlado pelo teste.
let inbox;
let mailer;
let clock;
const attachments = createAttachments(fileURLToPath(new URL('../exemplos/anexos', import.meta.url)));
const link = (e) => unsubscribeUrl('https://envios.test', 'segredo-0123456789abcdef', e);
const T0 = Date.parse('2026-12-09T12:00:00Z');

beforeAll(async () => {
  inbox = await startInbox();
  mailer = createMailer(smtpConfigFromEnv({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(inbox.port), SMTP_USER: inbox.user, SMTP_PASS: inbox.pass, MAIL_FROM: 'Loja <loja@remessa.test>', MAIL_REPLY_TO: 'sac@remessa.test' }));
});
afterAll(async () => {
  mailer.close();
  await inbox.close();
});
beforeEach(() => {
  inbox.clear();
  clock = T0;
});

const setup = (file = ':memory:') => {
  const store = createStore(file, { now: () => clock });
  const sender = createSender(store, { mailer, now: () => clock, unsubscribeLink: link, readAttachment: attachments.read, log: { error() {} } });
  return { store, sender };
};
/** Avança o relógio em passos, rodando o carteiro a cada passo. */
async function run(sender, ms, step = 1000) {
  for (let t = 0; t < ms; t += step) {
    await sender.tick();
    clock += step;
  }
}
const CSV = 'nome;email;valor;anexo\nAna;ana@cliente.test;10,00;boleto-ana-souza.pdf\nBruno <b>;bruno@cliente.test;20,00;\nCarla;carla@caixa-cheia.test;5,00;\nGabi;gabi@inexistente.test;7,00;\n';
const base = { name: 'Teste', subject: '{nome}, seu boleto', body: 'Olá **{nome}**, valor R$ {valor}.', csv: CSV, attachmentColumn: 'anexo' };

describe('carteiro', () => {
  it('entrega por SMTP com anexo, descadastro no cabeçalho e no rodapé, e dados escapados no HTML', async () => {
    const { store, sender } = setup();
    const c = store.create({ ...base, rate: 600 }, { attachmentInfo: attachments.info });
    await run(sender, 3000, 100);
    const ana = inbox.messages.find((m) => m.to[0] === 'ana@cliente.test');
    expect(ana).toMatchObject({ subject: 'Ana, seu boleto', fromText: '"Loja" <loja@remessa.test>', replyTo: 'sac@remessa.test', attachments: [{ filename: 'boleto-ana-souza.pdf', contentType: 'application/pdf' }] });
    expect(ana.headers['list-unsubscribe']).toBe(`<${link('ana@cliente.test')}>`);
    expect(ana.headers['list-unsubscribe-post']).toBe('List-Unsubscribe=One-Click');
    expect(ana.text).toContain('Olá Ana, valor R$ 10,00.');
    expect(ana.html).toContain('<strong>Ana</strong>');
    const bruno = inbox.messages.find((m) => m.to[0] === 'bruno@cliente.test');
    expect(bruno.html).toContain('Bruno &lt;b&gt;');
    expect(bruno.attachments).toEqual([]);
    const msgs = store.messages(c.id);
    expect(msgs.find((m) => m.email === 'ana@cliente.test')).toMatchObject({ status: 'enviado', attempts: 1, response: expect.stringMatching(/^250/), messageId: expect.stringMatching(/^<.+>$/) });
  });

  it('respeita o ritmo: 30 por minuto = um a cada 2 segundos', async () => {
    const { store, sender } = setup();
    store.create({ ...base, csv: 'email\na@x.test\nb@x.test\nc@x.test\nd@x.test\n', subject: 'oi', body: 'oi', attachmentColumn: null, rate: 30 });
    await run(sender, 4500, 250); // 0 s, 2 s e 4 s
    expect(inbox.messages).toHaveLength(3);
  });

  it('caixa cheia tenta de novo (1 e 5 min depois) e entra; caixa inexistente falha na hora', async () => {
    const { store, sender } = setup();
    const c = store.create({ ...base, rate: 600 }, { attachmentInfo: attachments.info });
    await run(sender, 2000, 100);
    let carla = store.messages(c.id).find((m) => m.email.startsWith('carla'));
    expect(carla).toMatchObject({ status: 'pendente', attempts: 1, error: expect.stringMatching(/^Recusado temporariamente \(452\)/), nextTryAt: expect.any(String) });
    expect(store.get(c.id).counts).toMatchObject({ enviado: 2, falhou: 1, pendente: 1, tentando: 1 });
    expect(store.messages(c.id).find((m) => m.email.startsWith('gabi'))).toMatchObject({ status: 'falhou', attempts: 1, error: expect.stringMatching(/caixa inexistente/) });
    await run(sender, RETRY_DELAYS[0] + 5000, 5000);
    expect(store.messages(c.id).find((m) => m.email.startsWith('carla')).attempts).toBe(2);
    await run(sender, RETRY_DELAYS[1] + 5000, 5000);
    carla = store.messages(c.id).find((m) => m.email.startsWith('carla'));
    expect(carla).toMatchObject({ status: 'enviado', attempts: 3 });
    expect(store.get(c.id)).toMatchObject({ status: 'concluido', counts: { enviado: 3, falhou: 1, pendente: 0 } });
    // Reenviar as falhas: volta para a fila e o envio reabre.
    const r = store.retryFailed(c.id);
    expect(r).toMatchObject({ requeued: 1, campaign: { status: 'enviando' } });
  });

  it('descadastrado no meio do envio é pulado; agendado só sai na hora; pausar, retomar e cancelar', async () => {
    const { store, sender } = setup();
    const at = new Date(T0 + 3600_000).toISOString();
    const c = store.create({ ...base, subject: 'Oi', body: 'Oi', attachmentColumn: null, csv: 'email\na@x.test\nb@x.test\nc@x.test\n', rate: 60, scheduledAt: at });
    expect(c.status).toBe('agendado');
    store.unsubscribe('B@x.test');
    await run(sender, 3000);
    expect(inbox.messages).toHaveLength(0);
    clock = T0 + 3600_000;
    await run(sender, 1000);
    expect(store.get(c.id).status).toBe('enviando');
    expect(inbox.messages).toHaveLength(1);
    store.pause(c.id);
    await run(sender, 5000);
    expect(inbox.messages).toHaveLength(1);
    expect(() => store.pause(c.id)).toThrow(StateError);
    store.resume(c.id);
    await run(sender, 3000);
    expect(inbox.messages.map((m) => m.to[0])).toEqual(['a@x.test', 'c@x.test']);
    expect(store.messages(c.id).find((m) => m.email === 'b@x.test')).toMatchObject({ status: 'ignorado', error: 'Descadastrou-se antes de chegar a vez.' });
    expect(store.get(c.id).status).toBe('concluido');

    const c2 = store.create({ ...base, subject: 'Oi', body: 'Oi', attachmentColumn: null, csv: 'email\nd@x.test\ne@x.test\n', rate: 1 });
    await run(sender, 1000);
    const cancelled = store.cancel(c2.id);
    expect(cancelled).toMatchObject({ status: 'cancelado', counts: { enviado: 1, ignorado: 1 } });
  });

  it('a fila sobrevive a reiniciar o servidor', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'remessa-'));
    const file = join(dir, 'r.db');
    try {
      let { store, sender } = setup(file);
      const c = store.create({ ...base, subject: 'Oi', body: 'Oi', attachmentColumn: null, csv: 'email\na@x.test\nb@x.test\nc@x.test\n', rate: 60 });
      await run(sender, 1000);
      store.close();
      ({ store, sender } = setup(file));
      await run(sender, 3000);
      expect(store.get(c.id).counts).toMatchObject({ enviado: 3, pendente: 0 });
      expect(inbox.messages).toHaveLength(3);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validação: campo inexistente com sugestão, nenhum destinatário, ritmo e data', () => {
    const { store } = setup();
    const err = (input) => {
      try {
        store.create(input);
      } catch (e) {
        if (e instanceof ValidationError) return e.details;
        throw e;
      }
      return null;
    };
    expect(err({ ...base, body: 'Oi {nmoe}' })).toEqual({ body: 'Campo que não existe na planilha: {nmoe} (não seria {nome}?).' });
    expect(err({ ...base, body: 'Oi {nome}', csv: 'nome;email\nA;sem-arroba\n', attachmentColumn: null })).toEqual({ csv: 'Nenhum destinatário válido na planilha.' });
    expect(err({ ...base, name: '', rate: 0, scheduledAt: '2020-01-01T00:00:00Z' })).toEqual({ name: 'Dê um nome ao envio (só você vê).', rate: 'Envios por minuto: de 1 a 600.', scheduledAt: 'Essa data já passou.' });
    expect(err({ ...base, csv: '' })).toEqual({ csv: 'Envie a planilha (CSV) com os destinatários.' });
  });
});
