/**
 * O carteiro: tira as mensagens da fila no ritmo escolhido (envios por minuto), respeita o
 * horário agendado, tenta de novo os erros temporários (1, 5 e 15 minutos depois) e marca
 * como falha os permanentes. Quem se descadastrou no meio do envio é pulado.
 */
import { buildMessage } from './shared/template.js';
import { isTemporary, describeError } from './mailer.js';

export const RETRY_DELAYS = [60_000, 5 * 60_000, 15 * 60_000];

/**
 * @param {ReturnType<import('./store.js').createStore>} store
 * @param {{ mailer: ReturnType<import('./mailer.js').createMailer>|null, unsubscribeLink?: (email: string) => string|null,
 *   readAttachment?: (name: string) => Promise<Buffer>, now?: () => number, log?: Console }} o
 */
export function createSender(store, { mailer, unsubscribeLink = () => null, readAttachment, now = () => Date.now(), log = console, retryDelays = RETRY_DELAYS }) {
  const lastSent = new Map(); // campanha → hora do último envio (ritmo por envio)
  let timer = null;
  let running = false;
  let busy = false;

  async function sendOne(campaign, row) {
    const data = JSON.parse(row.data);
    if (store.isSuppressed(row.email)) {
      store.markIgnored(row.id, 'Descadastrou-se antes de chegar a vez.');
      return;
    }
    const link = unsubscribeLink(row.email);
    const msg = buildMessage(campaign, data, { unsubscribeUrl: link });
    const message = { to: row.email, subject: msg.subject, text: msg.text, html: msg.html, headers: {} };
    if (link) {
      message.headers['List-Unsubscribe'] = `<${link}>`;
      message.headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
    }
    if (row.attachment) {
      try {
        message.attachments = [{ filename: row.attachment.split(/[\\/]/).pop(), content: await readAttachment(row.attachment) }];
      } catch (e) {
        store.markFailed(row.id, `Não foi possível ler o anexo "${row.attachment}": ${e.message}`);
        return;
      }
    }
    try {
      const info = await mailer.send(message);
      store.markSent(row.id, info);
    } catch (error) {
      const text = describeError(error);
      if (isTemporary(error) && row.attempts < retryDelays.length) store.markRetry(row.id, text, now() + retryDelays[row.attempts]);
      else store.markFailed(row.id, row.attempts >= retryDelays.length ? `${text} (desistiu depois de ${row.attempts + 1} tentativas)` : text);
    }
  }

  /** Uma passada: no máximo uma mensagem por envio ativo, se o ritmo permitir. */
  async function tick() {
    if (busy || !mailer) return 0;
    busy = true;
    let sent = 0;
    try {
      store.startDue();
      for (const { id, rate } of store.active()) {
        const gap = 60_000 / rate;
        if (now() - (lastSent.get(id) ?? -Infinity) < gap) continue;
        const row = store.nextMessage(id);
        if (!row) {
          store.finishIfDone(id);
          continue;
        }
        store.markStarted(id);
        lastSent.set(id, now());
        await sendOne(store.get(id), row);
        sent++;
        store.finishIfDone(id);
      }
    } catch (error) {
      log.error?.('Erro no envio:', error);
    } finally {
      busy = false;
    }
    return sent;
  }

  return {
    tick,
    /** Roda até a fila acabar (para testes e para a linha de comando). */
    async drain({ maxTicks = 100_000 } = {}) {
      for (let i = 0; i < maxTicks; i++) {
        await tick();
        if (!store.active().length) return;
        if (!Number.isFinite(store.nextDueAt())) return;
        await new Promise((r) => setTimeout(r, 0));
      }
    },
    start(intervalMs = 250) {
      if (running) return;
      running = true;
      const loop = async () => {
        if (!running) return;
        await tick();
        timer = setTimeout(loop, intervalMs);
      };
      loop();
    },
    stop() {
      running = false;
      clearTimeout(timer);
    },
    get running() {
      return running;
    },
  };
}
