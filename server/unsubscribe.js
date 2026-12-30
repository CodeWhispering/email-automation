/**
 * Descadastro: cada e-mail leva um link único (e o cabeçalho List-Unsubscribe, que faz o Gmail
 * e o Outlook mostrarem o botão "Cancelar inscrição"). O link carrega o e-mail e uma assinatura
 * HMAC: ninguém consegue descadastrar outra pessoa trocando o endereço no link.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

/** Segredo do .env ou de um arquivo gerado na primeira vez (data/segredo.key, fora do git). */
export function loadSecret(envValue, file) {
  if (envValue && envValue.length >= 16) return envValue;
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  const secret = randomBytes(32).toString('base64url');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${secret}\n`, { mode: 0o600 });
  return secret;
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');
const sign = (secret, email) => createHmac('sha256', secret).update(`descadastro:${email}`).digest('base64url').slice(0, 32);

export function unsubscribeUrl(baseUrl, secret, email) {
  return `${baseUrl.replace(/\/$/, '')}/descadastrar?e=${b64(email)}&t=${sign(secret, email)}`;
}

/** Confere o link. Devolve o e-mail ou null. */
export function verifyToken(secret, e, t) {
  let email;
  try {
    email = Buffer.from(String(e ?? ''), 'base64url').toString('utf8');
  } catch {
    return null;
  }
  if (!email.includes('@') || typeof t !== 'string') return null;
  const expected = Buffer.from(sign(secret, email));
  const given = Buffer.from(t);
  return given.length === expected.length && timingSafeEqual(given, expected) ? email : null;
}

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Página pública simples (sem JavaScript), no nome de quem envia. */
export function unsubscribePage({ sender, email, state, action }) {
  const body = {
    ask: `<p>Não quer mais receber os e-mails de <strong>${escapeHtml(sender)}</strong> em <strong>${escapeHtml(email)}</strong>?</p>
      <form method="post" action="${escapeHtml(action)}"><button type="submit">Descadastrar</button></form>`,
    done: `<p><strong>${escapeHtml(email)}</strong> foi descadastrado. Você não vai receber mais os envios de <strong>${escapeHtml(sender)}</strong>.</p>`,
    invalid: '<p>Este link de descadastro não é válido (pode ter sido copiado pela metade). Responda o e-mail pedindo o descadastro que a pessoa responsável faz por você.</p>',
  }[state];
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Descadastro</title>
<style>body{font:16px/1.55 system-ui,sans-serif;color:#222;background:#f4f1ea;margin:0;display:grid;place-items:center;min-height:100vh}main{background:#fff;max-width:440px;margin:16px;padding:28px 30px;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.08)}h1{font-size:1.25rem;margin:0 0 12px}button{font:inherit;font-weight:600;background:#7a2e1f;color:#fff;border:0;border-radius:8px;padding:10px 18px;cursor:pointer}</style></head>
<body><main><h1>Descadastro</h1>${body}</main></body></html>`;
}
