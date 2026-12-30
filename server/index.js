/**
 * Inicia o Remessa: painel, API, página de descadastro e o carteiro (fila de envio).
 * Variáveis em .env (veja .env.example). A senha do SMTP fica só no .env.
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// O módulo node:sqlite ainda é marcado como experimental no Node 22: esconde só esse aviso.
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...args) => (String(warning).includes('SQLite') ? undefined : emitWarning.call(process, warning, ...args));

const { loadEnvFile } = await import('./http.js');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
await loadEnvFile(resolve(root, '.env'));
const { createStore } = await import('./store.js');
const { createSender } = await import('./sender.js');
const { createMailer, smtpConfigFromEnv, publicConfig } = await import('./mailer.js');
const { createAttachments } = await import('./attachments.js');
const { loadSecret, unsubscribeUrl } = await import('./unsubscribe.js');
const { createRemessaServer } = await import('./app.js');

const env = process.env;
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
const int = (name, fallback, min, max) => {
  const v = env[name] === undefined || env[name] === '' ? fallback : Number(env[name]);
  if (!Number.isInteger(v) || v < min || v > max) fail(`${name} deve ser um número inteiro de ${min} a ${max}.`);
  return v;
};
const adminKey = (env.ADMIN_KEY ?? '').trim();
if (adminKey && adminKey.length < 16) fail('ADMIN_KEY precisa ter pelo menos 16 caracteres.');
const publicUrl = (env.PUBLIC_URL ?? '').trim().replace(/\/$/, '');
if (publicUrl && !/^https?:\/\/[^\s]+$/.test(publicUrl)) fail('PUBLIC_URL deve ser um endereço http(s), como https://envios.minhaempresa.com.br.');
const host = env.HOST || '127.0.0.1';
const port = int('PORT', 3024, 1, 65_535);
if (!adminKey && !['127.0.0.1', 'localhost', '::1'].includes(host)) console.warn('Atenção: HOST não é local e ADMIN_KEY está vazia; qualquer um na rede poderá enviar e-mails pelo painel.');

const config = smtpConfigFromEnv(env);
config.public = publicConfig(config);
const mailer = config.configured ? createMailer(config) : null;
if (!mailer) console.warn(`SMTP não configurado (${config.problems.join(' ')}). O painel abre, mas não envia.`);
const dataDir = resolve(root, env.DATA_DIR || 'data');
const secret = loadSecret(env.UNSUBSCRIBE_SECRET, resolve(dataDir, 'segredo.key'));
const unsubscribeLink = (email) => (publicUrl ? unsubscribeUrl(publicUrl, secret, email) : null);
const attachments = createAttachments(resolve(root, env.ANEXOS_DIR || 'anexos'), env.ANEXOS_DIR || 'anexos');
const store = createStore(resolve(dataDir, 'remessa.db'));
const sender = createSender(store, { mailer, unsubscribeLink, readAttachment: attachments.read });
const dist = resolve(root, 'dist');
const server = createRemessaServer({
  store,
  sender,
  mailer,
  config,
  attachments,
  secret,
  publicUrl,
  unsubscribeLink,
  adminKey,
  staticDir: existsSync(dist) ? dist : null,
  corsOrigins: (env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  trustProxy: env.TRUST_PROXY === 'true',
  rateLimit: { limit: int('RATE_LIMIT', 600, 10, 1_000_000), windowMs: 60_000 },
});
server.listen(port, host, () => {
  console.log(`Remessa em http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  if (!publicUrl) console.log('PUBLIC_URL vazio: os e-mails saem sem o link de descadastro (defina para envios a clientes).');
  if (mailer) sender.start();
});
const stop = () => {
  sender.stop();
  mailer?.close();
  server.close(() => {
    store.close();
    process.exit(0);
  });
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
