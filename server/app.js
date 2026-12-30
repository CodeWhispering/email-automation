/**
 * API do Remessa.
 *
 * Público: /descadastrar (página e o "um clique" do Gmail/Outlook). O resto (/api/…) é o
 * painel, com a ADMIN_KEY no cabeçalho X-Api-Key quando ela está definida.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { HttpError, createHttpServer, createRouter, intParam, readJson, readText, sendJson, sendText } from './http.js';
import { NotFoundError, StateError, ValidationError } from './store.js';
import { buildMessage } from './shared/template.js';
import { describeError } from './mailer.js';
import { unsubscribePage, verifyToken } from './unsubscribe.js';
import { toCsv } from './shared/report.js';

const digest = (s) => createHash('sha256').update(String(s)).digest();
const STATUS_LABEL = { pendente: 'Na fila', enviado: 'Enviado', falhou: 'Falhou', ignorado: 'Não enviado' };

/**
 * @param {{ store: ReturnType<import('./store.js').createStore>, sender: ReturnType<import('./sender.js').createSender>,
 *   mailer: ReturnType<import('./mailer.js').createMailer>|null, config: object, attachments: ReturnType<import('./attachments.js').createAttachments>,
 *   secret: string, publicUrl?: string, unsubscribeLink: (email: string) => string|null, adminKey?: string, staticDir?: string|null,
 *   corsOrigins?: string[], rateLimit?: object, trustProxy?: boolean }} o
 */
export function createRemessaServer({ store, sender, mailer, config, attachments, secret, publicUrl = '', unsubscribeLink, adminKey = '', staticDir = null, corsOrigins = [], rateLimit, trustProxy = false }) {
  const expected = adminKey ? digest(adminKey) : null;
  const wrap = (handler) => async (ctx) => {
    try {
      return await handler(ctx);
    } catch (error) {
      if (error instanceof ValidationError) throw new HttpError(422, 'validation_failed', error.message, error.details);
      if (error instanceof NotFoundError) throw new HttpError(404, 'not_found', error.message);
      if (error instanceof StateError) throw new HttpError(409, 'invalid_state', error.message);
      throw error;
    }
  };
  const admin = (handler) =>
    wrap(async (ctx) => {
      if (expected) {
        const h = ctx.req.headers;
        const given = h['x-api-key'] ?? /^Bearer\s+(.+)$/i.exec(String(h.authorization ?? ''))?.[1];
        if (!given) throw new HttpError(401, 'missing_key', 'O painel do Remessa exige a chave de administrador (cabeçalho X-Api-Key).');
        if (!timingSafeEqual(digest(given), expected)) throw new HttpError(401, 'invalid_key', 'Chave inválida.');
      }
      return handler(ctx);
    });
  const id = (params) => {
    if (!/^\d+$/.test(params.id)) throw new HttpError(404, 'not_found', 'Envio não encontrado.');
    return Number(params.id);
  };
  const body = (req) => readJson(req, { limit: 8 * 1024 * 1024 }).then((b) => b ?? {});
  const needMailer = () => {
    if (!mailer) throw new HttpError(503, 'smtp_not_configured', `O SMTP não está configurado: ${config.problems.join(' ')} Veja o .env.example.`);
  };

  /** Análise da planilha + prévia de um destinatário (sem gravar nada). */
  function preview(input) {
    let a;
    try {
      a = store.analyze(input, { attachmentInfo: attachments.info });
    } catch (error) {
      if (error instanceof ValidationError) return { errors: error.details, columns: [], rows: 0 };
      throw error;
    }
    const list = a.recipients.ok;
    const index = Math.min(Math.max(0, Number(input.index) || 0), Math.max(0, list.length - 1));
    const r = list[index];
    const msg = r ? buildMessage({ subject: input.subject ?? '', body: input.body ?? '' }, r.data, { unsubscribeUrl: unsubscribeLink(r.email) }) : null;
    return {
      errors: a.errors,
      columns: a.table.header,
      rows: a.table.rows.length,
      delimiter: a.table.delimiter,
      emailColumn: a.emailColumn,
      attachmentColumn: a.attachmentColumn,
      recipients: list.length,
      skipped: a.recipients.skipped.slice(0, 300),
      skippedCount: a.recipients.skipped.length,
      warnings: a.recipients.warnings.slice(0, 300),
      warningsCount: a.recipients.warnings.length,
      attachmentsTotal: list.reduce((s, x) => s + (x.attachment?.size ?? 0), 0),
      index,
      preview: r && { to: r.email, line: r.line, subject: msg.subject, text: msg.text, html: msg.html, missing: msg.missing, attachment: r.attachment },
    };
  }

  const router = createRouter()
    .get('/api/health', ({ res }) => sendJson(res, 200, { status: 'ok', protected: Boolean(adminKey), smtp: config.configured, sending: sender.running }))
    .get('/api/config', admin(({ res }) => sendJson(res, 200, { smtp: config.public, publicUrl: publicUrl || null, unsubscribe: Boolean(publicUrl), attachmentsDir: attachments.label ?? attachments.dir })))
    .post('/api/config/verify', admin(async ({ res }) => {
      needMailer();
      try {
        await mailer.verify();
        sendJson(res, 200, { ok: true, message: `Conectou em ${config.host}:${config.port} e o servidor aceitou o login.` });
      } catch (error) {
        sendJson(res, 200, { ok: false, message: describeError(error) });
      }
    }))
    .post('/api/preview', admin(async ({ req, res }) => sendJson(res, 200, preview(await body(req)))))
    .post('/api/test', admin(async ({ req, res }) => {
      needMailer();
      const input = await body(req);
      const to = String(input.to ?? '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new HttpError(422, 'validation_failed', 'Confira os campos destacados.', { to: 'Digite o e-mail que vai receber o teste.' });
      const p = preview(input);
      if (!p.preview) throw new HttpError(422, 'validation_failed', 'Confira os campos destacados.', Object.keys(p.errors).length ? p.errors : { csv: 'Nenhum destinatário válido para usar no teste.' });
      const message = { to, subject: `[TESTE] ${p.preview.subject}`, text: p.preview.text, html: p.preview.html };
      if (p.preview.attachment) message.attachments = [{ filename: p.preview.attachment.name.split(/[\\/]/).pop(), content: await attachments.read(p.preview.attachment.name) }];
      try {
        const info = await mailer.send(message);
        sendJson(res, 200, { ok: true, message: `Teste enviado para ${to} com os dados de ${p.preview.to}.`, messageId: info.messageId });
      } catch (error) {
        sendJson(res, 200, { ok: false, message: describeError(error) });
      }
    }))
    .get('/api/campaigns', admin(({ res }) => sendJson(res, 200, { campaigns: store.list() })))
    .post('/api/campaigns', admin(async ({ req, res }) => {
      needMailer();
      const c = store.create(await body(req), { attachmentInfo: attachments.info });
      sendJson(res, 201, c);
    }))
    .get('/api/campaigns/:id', admin(({ res, params }) => sendJson(res, 200, store.get(id(params)))))
    .delete('/api/campaigns/:id', admin(({ res, params }) => {
      store.remove(id(params));
      sendJson(res, 204);
    }))
    .get('/api/campaigns/:id/messages', admin(({ res, params, query }) => {
      const status = query.get('status') || null;
      if (status && !['pendente', 'enviado', 'falhou', 'ignorado', 'tentando'].includes(status)) throw new HttpError(400, 'invalid_parameter', 'status: pendente, tentando, enviado, falhou ou ignorado.');
      sendJson(res, 200, { messages: store.messages(id(params), { status, limit: intParam(query, 'limit', { min: 1, max: 1000, fallback: 200 }), offset: intParam(query, 'offset', { min: 0, max: 1e7, fallback: 0 }) }) });
    }))
    .get('/api/campaigns/:id/registro.csv', admin(({ res, params }) => {
      const c = store.get(id(params));
      const rows = [['Linha', 'E-mail', 'Situação', 'Tentativas', 'Enviado em', 'Detalhe', 'ID da mensagem']];
      for (const m of store.messages(c.id, { limit: 1e9 })) rows.push([m.line, m.email, m.status === 'pendente' && m.attempts ? 'Tentando de novo' : STATUS_LABEL[m.status], m.attempts, m.sentAt ? new Date(m.sentAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '', m.error ?? m.response ?? '', m.messageId ?? '']);
      for (const s of c.skipped) rows.push([s.line, s.email, 'Fora da lista', 0, '', s.reason, '']);
      rows.splice(1, rows.length - 1, ...rows.slice(1).sort((x, y) => x[0] - y[0]));
      sendText(res, 200, toCsv(rows), 'text/csv; charset=utf-8', { 'Content-Disposition': `attachment; filename="envio-${c.id}-registro.csv"` });
    }))
    .post('/api/campaigns/:id/pause', admin(({ res, params }) => sendJson(res, 200, store.pause(id(params)))))
    .post('/api/campaigns/:id/resume', admin(({ res, params }) => sendJson(res, 200, store.resume(id(params)))))
    .post('/api/campaigns/:id/cancel', admin(({ res, params }) => sendJson(res, 200, store.cancel(id(params)))))
    .post('/api/campaigns/:id/retry', admin(({ res, params }) => sendJson(res, 200, store.retryFailed(id(params)))))
    .get('/api/unsubscribes', admin(({ res }) => sendJson(res, 200, { unsubscribes: store.unsubscribes() })))
    .post('/api/unsubscribes', admin(async ({ req, res }) => sendJson(res, 201, store.unsubscribe((await body(req)).email, { source: 'manual' }))))
    .delete('/api/unsubscribes/:email', admin(({ res, params }) => {
      store.resubscribe(params.email);
      sendJson(res, 204);
    }))
    .get('/api/unsubscribes.csv', admin(({ res }) => {
      const rows = [['E-mail', 'Quando', 'Como'], ...store.unsubscribes().map((u) => [u.email, new Date(u.at).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }), u.source === 'link' ? 'Link do e-mail' : u.source === 'um-clique' ? 'Botão do Gmail/Outlook' : 'Pelo painel'])];
      sendText(res, 200, toCsv(rows), 'text/csv; charset=utf-8', { 'Content-Disposition': 'attachment; filename="descadastros.csv"' });
    }));

  /** Página pública de descadastro (GET mostra o botão, POST confirma; o POST também é o "um clique"). */
  async function fallback(req, res, url) {
    if (url.pathname !== '/descadastrar') return false;
    const email = verifyToken(secret, url.searchParams.get('e'), url.searchParams.get('t'));
    const sender = config.from.replace(/\s*<[^>]+>\s*$/, '').replace(/^"|"$/g, '') || config.from;
    const html = (state, status = 200) => sendText(res, status, unsubscribePage({ sender, email, state, action: `${url.pathname}${url.search}` }), 'text/html; charset=utf-8', { 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" });
    if (!email) return html('invalid', 400), true;
    if (req.method === 'GET' || req.method === 'HEAD') return html(store.isSuppressed(email) ? 'done' : 'ask'), true;
    if (req.method !== 'POST') return sendText(res, 405, 'Método não permitido', 'text/plain; charset=utf-8', { Allow: 'GET, POST' }), true;
    const form = await readText(req, { limit: 4096 }).catch(() => '');
    store.unsubscribe(email, { source: /List-Unsubscribe=One-Click/.test(form) ? 'um-clique' : 'link' });
    return html('done'), true;
  }

  return createHttpServer({ router, staticDir, corsOrigins, rateLimit, trustProxy, fallback });
}
