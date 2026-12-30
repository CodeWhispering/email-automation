/**
 * Sobe o Remessa de verdade (banco em memória) ligado à caixa de entrada local (SMTP de
 * mentira) e um endpoint para os testes lerem o que chegou. Imprime CAIXA= e PORT=.
 * NO_SMTP=1 sobe sem SMTP configurado; ADMIN_KEY protege o painel.
 */
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { startInbox } from '../../scripts/caixa-local.mjs';
import { createStore } from '../../server/store.js';
import { createSender } from '../../server/sender.js';
import { createMailer, smtpConfigFromEnv, publicConfig } from '../../server/mailer.js';
import { createAttachments } from '../../server/attachments.js';
import { unsubscribeUrl } from '../../server/unsubscribe.js';
import { createRemessaServer } from '../../server/app.js';

const inbox = await startInbox();
const env = process.env.NO_SMTP ? {} : { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(inbox.port), SMTP_SECURE: 'false', SMTP_USER: inbox.user, SMTP_PASS: process.env.SMTP_PASS ?? inbox.pass, MAIL_FROM: 'Loja Teste <loja@remessa.test>' };
const config = smtpConfigFromEnv(env);
config.public = publicConfig(config);
const mailer = config.configured ? createMailer(config) : null;
const secret = 'segredo-dos-testes-0123456789';
let base = '';
const unsubscribeLink = (email) => unsubscribeUrl(base, secret, email);
const store = createStore(':memory:');
const attachments = createAttachments(fileURLToPath(new URL('../../exemplos/anexos', import.meta.url)), 'exemplos/anexos');
const sender = createSender(store, { mailer, unsubscribeLink, readAttachment: attachments.read, retryDelays: [150, 300, 600], log: { error() {} } });
const server = createRemessaServer({ store, sender, mailer, config, attachments, secret, publicUrl: 'http://teste', unsubscribeLink, adminKey: process.env.ADMIN_KEY ?? '' });

const box = http.createServer((req, res) => {
  if (req.method === 'POST') inbox.clear();
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(inbox.messages));
});
await new Promise((r) => box.listen(0, '127.0.0.1', r));
server.listen(0, '127.0.0.1', () => {
  base = `http://127.0.0.1:${server.address().port}`;
  if (mailer) sender.start(25);
  console.log(`CAIXA=http://127.0.0.1:${box.address().port}\nPORT=${server.address().port}`);
});
process.on('SIGTERM', async () => {
  sender.stop();
  mailer?.close();
  await inbox.close();
  server.close(() => process.exit(0));
});
