/**
 * Demonstração completa sem mandar e-mail para ninguém: sobe a caixa de entrada local (SMTP de
 * mentira), o Remessa ligado a ela e uma página para ver os e-mails que "chegaram".
 *
 *   npm run demo            → painel em http://localhost:3024, caixa em http://localhost:3026
 *
 * O histórico é feito com envios DE VERDADE para a caixa local (relógio adiantado): um envio de
 * novembro já concluído, com uma caixa cheia que entrou na segunda tentativa, um endereço
 * inexistente e um descadastro pelo botão do Gmail. Clientes e empresas são fictícios.
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { startInbox } from './caixa-local.mjs';
import { createStore } from '../server/store.js';
import { createSender } from '../server/sender.js';
import { createMailer, smtpConfigFromEnv, publicConfig } from '../server/mailer.js';
import { createAttachments } from '../server/attachments.js';
import { unsubscribeUrl } from '../server/unsubscribe.js';
import { createRemessaServer } from '../server/app.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
};
const port = Number(arg('--porta', 3024));
const publicUrl = `http://localhost:${port}`;
const secret = 'segredo-da-demonstracao-0123456789';

const inbox = await startInbox();
const config = smtpConfigFromEnv({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(inbox.port), SMTP_SECURE: 'false', SMTP_USER: inbox.user, SMTP_PASS: inbox.pass, MAIL_FROM: 'Escritório Modelo <cobranca@escritoriomodelo.example>', MAIL_REPLY_TO: 'financeiro@escritoriomodelo.example' });
config.public = publicConfig(config);
config.public.host = 'caixa local (demonstração)';
const mailer = createMailer(config);
let offset = 0;
const now = () => Date.now() + offset;
const store = createStore(':memory:', { now });
const attachments = createAttachments(resolve(root, 'exemplos/anexos'), 'exemplos/anexos');
const unsubscribeLink = (email) => unsubscribeUrl(publicUrl, secret, email);
const sender = createSender(store, { mailer, now, unsubscribeLink, readAttachment: attachments.read, retryDelays: [20_000, 60_000, 120_000], log: { error() {} } });
const csv = await readFile(resolve(root, 'public/exemplos/clientes.csv'), 'utf8');

// ───── histórico: novembro, enviado "de verdade" para a caixa local ─────
const DAY = 86_400_000;
offset = -9 * DAY;
const nov = store.create(
  {
    name: 'Boletos de novembro',
    subject: '{nome}, seu boleto de novembro chegou',
    body: 'Olá, {nome}!\n\nSegue em anexo o boleto da mensalidade de **{empresa|sua empresa}**, no valor de R$ {valor}.\n\nQualquer dúvida, é só responder este e-mail.\n\nAbraço,\nEquipe do Escritório Modelo',
    csv: csv.replace(/12\/2026/g, '11/2026'),
    attachmentColumn: 'anexo',
    rate: 30,
  },
  { attachmentInfo: attachments.info },
);
for (let i = 0; i < 400 && store.get(nov.id).status === 'enviando'; i++) {
  await sender.tick();
  offset += 2_100;
}
// Um cliente clicou em "Cancelar inscrição" no Gmail (o POST de um clique do List-Unsubscribe).
offset = -8 * DAY;
store.unsubscribe('karen.oliveira@example.com', { source: 'um-clique', campaignId: nov.id });
offset = -2 * DAY;
store.unsubscribe('lucas.ferreira@example.com', { source: 'link', campaignId: nov.id });
offset = 0;

// Um envio agendado para amanhã às 9h.
const tomorrow = new Date(Date.now() + DAY);
tomorrow.setHours(9, 0, 0, 0);
store.create(
  { name: 'Aviso de recesso de fim de ano', subject: 'Recesso de fim de ano — {empresa|Escritório Modelo}', body: 'Olá, {nome}!\n\nNosso escritório estará em recesso de 24/12 a 02/01. Os boletos de dezembro seguem com vencimento normal.\n\nBoas festas!', csv, rate: 30, scheduledAt: tomorrow.toISOString() },
  { attachmentInfo: attachments.info },
);

const dist = resolve(root, 'dist');
const server = createRemessaServer({ store, sender, mailer, config, attachments, secret, publicUrl, unsubscribeLink, staticDir: existsSync(dist) ? dist : null });

// ───── a caixa de entrada para ver o que chegou ─────
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const inboxPage = http.createServer((req, res) => {
  const list = [...inbox.messages].reverse();
  const id = Number(new URL(req.url, 'http://x').searchParams.get('m') ?? 0);
  const m = list[id];
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Caixa local</title><style>
body{margin:0;font:14px/1.5 system-ui,sans-serif;display:grid;grid-template-columns:340px 1fr;height:100vh;color:#222}
nav{border-right:1px solid #ddd;overflow:auto;background:#f7f7f5}nav h1{font-size:15px;margin:0;padding:12px 14px;border-bottom:1px solid #ddd}
nav a{display:block;padding:9px 14px;border-bottom:1px solid #eee;text-decoration:none;color:inherit}nav a.on{background:#e3ebf7}nav small{color:#777;display:block}
section{display:grid;grid-template-rows:auto 1fr}header{padding:14px 18px;border-bottom:1px solid #ddd}header h2{margin:0 0 6px;font-size:18px}header p{margin:2px 0;color:#555}
iframe{border:0;width:100%;height:100%}</style></head><body>
<nav><h1>Caixa local · ${list.length} e-mails</h1>${list.map((x, i) => `<a href="?m=${i}" class="${i === id ? 'on' : ''}"><b>${esc(x.to.join(', '))}</b><small>${esc(x.subject)}</small></a>`).join('')}</nav>
<section>${m ? `<header><h2>${esc(m.subject)}</h2><p>De: ${esc(m.fromText)} · Para: ${esc(m.to.join(', '))}</p><p>Responder para: ${esc(m.replyTo ?? '—')} · List-Unsubscribe: ${esc(m.headers['list-unsubscribe'] ?? '—')}</p>${m.attachments.length ? `<p>📎 ${m.attachments.map((a) => `${esc(a.filename)} (${Math.ceil(a.size / 1024)} KB)`).join(', ')}</p>` : ''}</header><iframe sandbox srcdoc="${esc(m.html)}"></iframe>` : '<header><h2>Nenhum e-mail ainda</h2></header>'}</section></body></html>`);
});

server.listen(port, '127.0.0.1', () => {
  inboxPage.listen(port + 2, '127.0.0.1', () => {
    sender.start(200);
    console.log(`Remessa (demonstração) em ${publicUrl}\nCaixa local em http://localhost:${port + 2}\nSMTP local na porta ${inbox.port}`);
    process.send?.({ ready: true });
  });
});
const stop = async () => {
  sender.stop();
  mailer.close();
  await inbox.close();
  server.close();
  inboxPage.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
