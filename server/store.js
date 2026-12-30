/**
 * Envios, mensagens (uma por destinatário) e descadastros, em SQLite (node:sqlite).
 * A fila fica no banco: se o servidor reiniciar no meio de um envio, ele continua de onde parou.
 */
import { openDatabase, transaction } from './db.js';
import { parseCsv as readCsv, CsvError } from './shared/csv.js';
import { unknownFields } from './shared/template.js';
import { buildRecipients, detectEmailColumn, normalizeEmail, emailProblem } from './shared/recipients.js';

export class ValidationError extends Error {
  constructor(details, message = 'Confira os campos destacados.') {
    super(message);
    this.details = details;
  }
}
export class NotFoundError extends Error {}
export class StateError extends Error {}

export const MAX_RECIPIENTS = 20_000;
export const STATUSES = ['agendado', 'enviando', 'pausado', 'concluido', 'cancelado'];

const MIGRATIONS = [
  `CREATE TABLE campaigns (
     id INTEGER PRIMARY KEY,
     name TEXT NOT NULL,
     subject TEXT NOT NULL,
     body TEXT NOT NULL,
     email_column TEXT NOT NULL,
     attachment_column TEXT,
     columns TEXT NOT NULL,
     status TEXT NOT NULL,
     rate INTEGER NOT NULL,
     scheduled_at INTEGER,
     created_at INTEGER NOT NULL,
     started_at INTEGER,
     finished_at INTEGER,
     skipped TEXT NOT NULL DEFAULT '[]'
   );
   CREATE TABLE messages (
     id INTEGER PRIMARY KEY,
     campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
     line INTEGER NOT NULL,
     email TEXT NOT NULL,
     data TEXT NOT NULL,
     attachment TEXT,
     status TEXT NOT NULL DEFAULT 'pendente',
     attempts INTEGER NOT NULL DEFAULT 0,
     next_try_at INTEGER NOT NULL DEFAULT 0,
     last_error TEXT,
     smtp_response TEXT,
     message_id TEXT,
     sent_at INTEGER
   );
   CREATE INDEX messages_queue ON messages (campaign_id, status, next_try_at);
   CREATE TABLE unsubscribes (
     email TEXT PRIMARY KEY,
     at INTEGER NOT NULL,
     source TEXT NOT NULL,
     campaign_id INTEGER
   );`,
];

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

export function createStore(file = ':memory:', { now = () => Date.now() } = {}) {
  const db = openDatabase(file, MIGRATIONS);

  const counts = (id) => {
    const out = { total: 0, pendente: 0, enviado: 0, falhou: 0, ignorado: 0, tentando: 0 };
    for (const r of db.prepare('SELECT status, attempts, COUNT(*) AS n FROM messages WHERE campaign_id = ? GROUP BY status, attempts > 0').all(id)) {
      out[r.status] += r.n;
      out.total += r.n;
      if (r.status === 'pendente' && r.attempts > 0) out.tentando += r.n;
    }
    return out;
  };

  const shape = (c) =>
    c && {
      id: c.id,
      name: c.name,
      subject: c.subject,
      body: c.body,
      emailColumn: c.email_column,
      attachmentColumn: c.attachment_column,
      columns: JSON.parse(c.columns),
      status: c.status,
      rate: c.rate,
      scheduledAt: iso(c.scheduled_at),
      createdAt: iso(c.created_at),
      startedAt: iso(c.started_at),
      finishedAt: iso(c.finished_at),
      skipped: JSON.parse(c.skipped),
      counts: counts(c.id),
    };

  const get = (id) => {
    const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
    if (!c) throw new NotFoundError('Envio não encontrado.');
    return shape(c);
  };

  const suppressedSet = () => new Set(db.prepare('SELECT email FROM unsubscribes').all().map((r) => r.email));

  /**
   * Lê a planilha e confere tudo, sem gravar: o painel mostra o resultado antes de criar.
   * Lança ValidationError com os campos que impedem o envio.
   */
  function analyze(input, { attachmentInfo } = {}) {
    const errors = {};
    const csv = String(input.csv ?? '');
    let table = null;
    if (!csv.trim()) errors.csv = 'Envie a planilha (CSV) com os destinatários.';
    else {
      try {
        table = readCsv(csv);
      } catch (e) {
        if (!(e instanceof CsvError)) throw e;
        errors.csv = e.message;
      }
    }
    const subject = String(input.subject ?? '');
    const body = String(input.body ?? '');
    if (!subject.trim()) errors.subject = 'Escreva o assunto.';
    else if (subject.length > 250) errors.subject = 'Assunto com mais de 250 caracteres.';
    if (!body.trim()) errors.body = 'Escreva a mensagem.';
    else if (body.length > 50_000) errors.body = 'Mensagem longa demais (máximo de 50 mil caracteres).';
    if (!table) throw new ValidationError(errors);
    if (table.rows.length > MAX_RECIPIENTS) errors.csv = `Planilha com ${table.rows.length} linhas; o máximo por envio é ${MAX_RECIPIENTS}.`;

    const emailColumn = input.emailColumn || detectEmailColumn(table.header, table.rows);
    if (!emailColumn) errors.emailColumn = 'Não achei uma coluna de e-mail. Escolha qual é.';
    else if (!table.header.includes(emailColumn)) errors.emailColumn = `A coluna "${emailColumn}" não existe na planilha.`;
    const attachmentColumn = input.attachmentColumn || null;
    if (attachmentColumn && !table.header.includes(attachmentColumn)) errors.attachmentColumn = `A coluna "${attachmentColumn}" não existe na planilha.`;
    const unknown = unknownFields([subject, body], table.header);
    if (unknown.length) {
      const msg = unknown.map((u) => `{${u.name}}${u.suggestion ? ` (não seria {${u.suggestion}}?)` : ''}`).join(', ');
      if (unknownFields([subject], table.header).length) errors.subject = `Campo que não existe na planilha: ${msg}.`;
      else errors.body = `Campo que não existe na planilha: ${msg}.`;
    }
    let recipients = { ok: [], skipped: [], warnings: [] };
    if (!errors.emailColumn && !errors.attachmentColumn) {
      recipients = buildRecipients(table, { emailColumn, attachmentColumn, templates: [subject, body], suppressed: suppressedSet(), attachmentInfo });
      if (!recipients.ok.length && !errors.csv) errors.csv = 'Nenhum destinatário válido na planilha.';
    }
    return { table, emailColumn, attachmentColumn, recipients, errors, unknown };
  }

  function create(input, { attachmentInfo } = {}) {
    const a = analyze(input, { attachmentInfo });
    const errors = { ...a.errors };
    const name = String(input.name ?? '').trim();
    if (!name) errors.name = 'Dê um nome ao envio (só você vê).';
    else if (name.length > 120) errors.name = 'Nome com mais de 120 caracteres.';
    const rate = input.rate === undefined || input.rate === null || input.rate === '' ? 20 : Number(input.rate);
    if (!Number.isInteger(rate) || rate < 1 || rate > 600) errors.rate = 'Envios por minuto: de 1 a 600.';
    let scheduledAt = null;
    if (input.scheduledAt) {
      scheduledAt = Date.parse(input.scheduledAt);
      if (Number.isNaN(scheduledAt)) errors.scheduledAt = 'Data e hora inválidas.';
      else if (scheduledAt < now() - 60_000) errors.scheduledAt = 'Essa data já passou.';
    }
    if (Object.keys(errors).length) throw new ValidationError(errors);
    const t = now();
    const id = transaction(db, () => {
      const r = db
        .prepare('INSERT INTO campaigns (name, subject, body, email_column, attachment_column, columns, status, rate, scheduled_at, created_at, skipped) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(name, input.subject, input.body, a.emailColumn, a.attachmentColumn, JSON.stringify(a.table.header), scheduledAt && scheduledAt > t ? 'agendado' : 'enviando', rate, scheduledAt, t, JSON.stringify(a.recipients.skipped));
      const cid = Number(r.lastInsertRowid);
      const ins = db.prepare('INSERT INTO messages (campaign_id, line, email, data, attachment) VALUES (?, ?, ?, ?, ?)');
      for (const m of a.recipients.ok) ins.run(cid, m.line, m.email, JSON.stringify(m.data), m.attachment?.name ?? null);
      return cid;
    });
    return get(id);
  }

  function list() {
    return db.prepare('SELECT * FROM campaigns ORDER BY id DESC').all().map(shape);
  }

  const setStatus = (id, from, to, extra = '') => {
    const c = get(id);
    if (!from.includes(c.status)) throw new StateError(`Não dá para fazer isso com um envio "${c.status}".`);
    db.prepare(`UPDATE campaigns SET status = ?${extra} WHERE id = ?`).run(to, id);
    return get(id);
  };

  return {
    db,
    analyze,
    create,
    list,
    get,
    pause: (id) => setStatus(id, ['enviando', 'agendado'], 'pausado'),
    resume: (id) => {
      const c = get(id);
      const to = c.scheduledAt && Date.parse(c.scheduledAt) > now() ? 'agendado' : 'enviando';
      return setStatus(id, ['pausado'], to);
    },
    cancel: (id) =>
      transaction(db, () => {
        const c = setStatus(id, ['enviando', 'agendado', 'pausado'], 'cancelado', ', finished_at = ' + now());
        db.prepare("UPDATE messages SET status = 'ignorado', last_error = 'Envio cancelado.' WHERE campaign_id = ? AND status = 'pendente'").run(id);
        return get(c.id);
      }),
    /** Volta as que falharam para a fila (ex.: depois de arrumar a senha do SMTP). */
    retryFailed(id) {
      const c = get(id);
      if (c.status === 'cancelado') throw new StateError('O envio foi cancelado.');
      const n = transaction(db, () => {
        const r = db.prepare("UPDATE messages SET status = 'pendente', attempts = 0, next_try_at = 0, last_error = NULL WHERE campaign_id = ? AND status = 'falhou'").run(id);
        if (r.changes && c.status === 'concluido') db.prepare("UPDATE campaigns SET status = 'enviando', finished_at = NULL WHERE id = ?").run(id);
        return r.changes;
      });
      return { requeued: n, campaign: get(id) };
    },
    remove(id) {
      const c = get(id);
      if (c.status === 'enviando') throw new StateError('Pause ou cancele o envio antes de apagar.');
      db.prepare('DELETE FROM campaigns WHERE id = ?').run(id);
    },
    messages(id, { status = null, limit = 200, offset = 0 } = {}) {
      get(id);
      const where = status === 'tentando' ? "AND status = 'pendente' AND attempts > 0" : status ? 'AND status = ?' : '';
      const args = status && status !== 'tentando' ? [id, status] : [id];
      const rows = db.prepare(`SELECT * FROM messages WHERE campaign_id = ? ${where} ORDER BY line LIMIT ? OFFSET ?`).all(...args, limit, offset);
      return rows.map((m) => ({
        id: m.id,
        line: m.line,
        email: m.email,
        data: JSON.parse(m.data),
        attachment: m.attachment,
        status: m.status,
        attempts: m.attempts,
        nextTryAt: m.status === 'pendente' && m.attempts ? iso(m.next_try_at) : null,
        error: m.last_error,
        response: m.smtp_response,
        messageId: m.message_id,
        sentAt: iso(m.sent_at),
      }));
    },

    // ───── fila (usada pelo sender) ─────
    /** Agendados cuja hora chegou passam a "enviando". */
    startDue() {
      const t = now();
      return db.prepare("UPDATE campaigns SET status = 'enviando' WHERE status = 'agendado' AND scheduled_at <= ?").run(t).changes;
    },
    active: () => db.prepare("SELECT id, rate FROM campaigns WHERE status = 'enviando' ORDER BY id").all(),
    nextMessage(campaignId) {
      return db.prepare("SELECT * FROM messages WHERE campaign_id = ? AND status = 'pendente' AND next_try_at <= ? ORDER BY attempts > 0, line LIMIT 1").get(campaignId, now()) ?? null;
    },
    markStarted: (id) => db.prepare('UPDATE campaigns SET started_at = COALESCE(started_at, ?) WHERE id = ?').run(now(), id),
    markSent: (mid, { messageId, response }) => db.prepare("UPDATE messages SET status = 'enviado', attempts = attempts + 1, sent_at = ?, message_id = ?, smtp_response = ?, last_error = NULL WHERE id = ?").run(now(), messageId ?? null, response ?? null, mid),
    markRetry: (mid, error, nextAt) => db.prepare('UPDATE messages SET attempts = attempts + 1, next_try_at = ?, last_error = ? WHERE id = ?').run(nextAt, error, mid),
    markFailed: (mid, error) => db.prepare("UPDATE messages SET status = 'falhou', attempts = attempts + 1, last_error = ? WHERE id = ?").run(error, mid),
    markIgnored: (mid, reason) => db.prepare("UPDATE messages SET status = 'ignorado', last_error = ? WHERE id = ?").run(reason, mid),
    /** Termina o envio quando não sobra nada pendente. */
    finishIfDone(id) {
      const left = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE campaign_id = ? AND status = 'pendente'").get(id).n;
      if (!left) db.prepare("UPDATE campaigns SET status = 'concluido', finished_at = ? WHERE id = ? AND status = 'enviando'").run(now(), id);
      return !left;
    },
    /** Quando a próxima mensagem fica pronta (para o agendador dormir até lá). */
    nextDueAt() {
      const r = db.prepare("SELECT MIN(m.next_try_at) AS t FROM messages m JOIN campaigns c ON c.id = m.campaign_id WHERE c.status = 'enviando' AND m.status = 'pendente'").get();
      const s = db.prepare("SELECT MIN(scheduled_at) AS t FROM campaigns WHERE status = 'agendado'").get();
      return Math.min(r.t ?? Infinity, s.t ?? Infinity);
    },

    // ───── descadastros ─────
    isSuppressed: (email) => Boolean(db.prepare('SELECT 1 FROM unsubscribes WHERE email = ?').get(normalizeEmail(email))),
    unsubscribe(email, { source = 'link', campaignId = null } = {}) {
      const e = normalizeEmail(email);
      const problem = emailProblem(e);
      if (problem) throw new ValidationError({ email: problem });
      db.prepare('INSERT INTO unsubscribes (email, at, source, campaign_id) VALUES (?, ?, ?, ?) ON CONFLICT(email) DO NOTHING').run(e, now(), source, campaignId);
      return { email: e };
    },
    resubscribe(email) {
      const r = db.prepare('DELETE FROM unsubscribes WHERE email = ?').run(normalizeEmail(email));
      if (!r.changes) throw new NotFoundError('Esse e-mail não está descadastrado.');
    },
    unsubscribes: () => db.prepare('SELECT email, at, source, campaign_id AS campaignId FROM unsubscribes ORDER BY at DESC').all().map((r) => ({ ...r, at: iso(r.at) })),
    close: () => db.close(),
  };
}
