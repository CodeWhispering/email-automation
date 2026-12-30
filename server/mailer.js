/**
 * Envio por SMTP com o Nodemailer. A configuração vem só das variáveis de ambiente (.env):
 * a senha nunca passa pelo painel nem vai para o banco.
 *
 * Os erros são separados em temporários (servidor ocupado, limite de envio, conexão caiu:
 * vale tentar de novo mais tarde) e permanentes (caixa não existe, endereço recusado).
 */
import nodemailer from 'nodemailer';

export class ConfigError extends Error {}

/** Lê e confere a configuração SMTP de um objeto de ambiente. */
export function smtpConfigFromEnv(env) {
  const host = (env.SMTP_HOST ?? '').trim();
  const from = (env.MAIL_FROM ?? '').trim();
  const port = env.SMTP_PORT ? Number(env.SMTP_PORT) : 587;
  const problems = [];
  if (!host) problems.push('SMTP_HOST não definido.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push('SMTP_PORT inválida.');
  if (!from) problems.push('MAIL_FROM não definido (ex.: "Loja Exemplo <contato@lojaexemplo.com.br>").');
  else if (!/@/.test(from)) problems.push('MAIL_FROM precisa ter um endereço de e-mail.');
  const secure = env.SMTP_SECURE ? env.SMTP_SECURE === 'true' : port === 465;
  return {
    configured: problems.length === 0,
    problems,
    host,
    port,
    secure,
    user: (env.SMTP_USER ?? '').trim(),
    pass: env.SMTP_PASS ?? '',
    from,
    replyTo: (env.MAIL_REPLY_TO ?? '').trim() || null,
    // Só para servidores de teste locais: aceita certificado não confiável.
    allowSelfSigned: env.SMTP_ALLOW_SELF_SIGNED === 'true',
  };
}

/** O que o painel pode ver da configuração (sem a senha). */
export function publicConfig(c) {
  return {
    configured: c.configured,
    problems: c.problems,
    host: c.host,
    port: c.port,
    secure: c.secure,
    user: c.user ? `${c.user.slice(0, 2)}•••${c.user.includes('@') ? c.user.slice(c.user.indexOf('@')) : ''}` : null,
    from: c.from,
    replyTo: c.replyTo,
  };
}

/** Temporário = vale tentar de novo depois. */
export function isTemporary(error) {
  const code = Number(error?.responseCode);
  if (code >= 400 && code < 500) return true;
  if (code >= 500) return false;
  return ['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'ECONNRESET', 'ECONNREFUSED', 'EDNS', 'EAI_AGAIN', 'ETLS'].includes(error?.code) || /timeout|ECONN/i.test(String(error?.message));
}

/** Mensagem curta e em português para o registro de envio. */
export function describeError(error) {
  const code = Number(error?.responseCode);
  const server = error?.response ? ` Resposta do servidor: ${String(error.response).slice(0, 300)}` : '';
  if (error?.code === 'EAUTH') return `Usuário ou senha do SMTP recusados.${server}`;
  if (['ECONNREFUSED', 'ECONNECTION'].includes(error?.code)) return `Não foi possível conectar ao servidor SMTP.${server}`;
  if (error?.code === 'ETIMEDOUT') return 'O servidor SMTP demorou demais para responder.';
  if (code === 550 || code === 551 || code === 553) return `Endereço recusado pelo servidor (caixa inexistente ou bloqueada).${server}`;
  if (code === 552) return `Mensagem grande demais ou caixa cheia.${server}`;
  if (code >= 400 && code < 500) return `Recusado temporariamente (${code}); vai tentar de novo.${server}`;
  return `${error?.message ?? error}`.slice(0, 400);
}

export function createMailer(config, { transport } = {}) {
  if (!config.configured && !transport) throw new ConfigError(config.problems.join(' '));
  const t =
    transport ??
    nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      auth: config.user ? { user: config.user, pass: config.pass } : undefined,
      pool: true,
      maxConnections: 2,
      connectionTimeout: 20_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
      tls: config.allowSelfSigned ? { rejectUnauthorized: false } : undefined,
    });
  return {
    from: config.from,
    replyTo: config.replyTo,
    async verify() {
      await t.verify();
      return true;
    },
    /** Devolve { messageId, response } ou lança o erro do SMTP. */
    async send(message) {
      const info = await t.sendMail({ from: config.from, replyTo: config.replyTo ?? undefined, ...message });
      if (info.rejected?.length) {
        const err = new Error(`Destinatário recusado: ${info.rejected.join(', ')}`);
        err.responseCode = 550;
        err.response = info.response;
        throw err;
      }
      return { messageId: info.messageId, response: info.response };
    },
    close: () => t.close?.(),
  };
}
