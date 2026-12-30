/**
 * Caixa de entrada local: um servidor SMTP de mentira (smtp-server, só em desenvolvimento) que
 * guarda as mensagens na memória em vez de entregar. Serve para testar o Remessa sem mandar
 * e-mail de verdade para ninguém.
 *
 * Para simular problemas de entrega, use estes domínios na planilha:
 *   @caixa-cheia.test   → recusa temporária (452) nas duas primeiras tentativas
 *   @inexistente.test   → caixa não existe (550, permanente)
 */
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';

export async function startInbox({ port = 0, host = '127.0.0.1', user = 'teste', pass = 'senha-de-teste' } = {}) {
  const messages = [];
  const attempts = new Map();
  const server = new SMTPServer({
    authOptional: false,
    disabledCommands: ['STARTTLS'],
    logger: false,
    onAuth(auth, session, cb) {
      if (auth.username === user && auth.password === pass) return cb(null, { user });
      return cb(Object.assign(new Error('Usuário ou senha inválidos'), { responseCode: 535 }));
    },
    onRcptTo(address, session, cb) {
      const to = address.address.toLowerCase();
      if (to.endsWith('@inexistente.test')) return cb(Object.assign(new Error('5.1.1 Caixa postal não existe'), { responseCode: 550 }));
      if (to.endsWith('@caixa-cheia.test')) {
        const n = (attempts.get(to) ?? 0) + 1;
        attempts.set(to, n);
        if (n <= 2) return cb(Object.assign(new Error('4.2.2 Caixa cheia, tente mais tarde'), { responseCode: 452 }));
      }
      return cb();
    },
    onData(stream, session, cb) {
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', async () => {
        const raw = Buffer.concat(chunks);
        const mail = await simpleParser(raw);
        messages.push({
          to: session.envelope.rcptTo.map((r) => r.address),
          from: session.envelope.mailFrom.address,
          fromText: mail.from?.text ?? '',
          replyTo: mail.replyTo?.text ?? null,
          subject: mail.subject,
          text: mail.text,
          html: mail.html || '',
          headers: Object.fromEntries(mail.headerLines.map((h) => [h.key, h.line.slice(h.line.indexOf(':') + 1).replace(/\r?\n\s+/g, ' ').trim()])),
          attachments: mail.attachments.map((a) => ({ filename: a.filename, size: a.size, contentType: a.contentType })),
          receivedAt: new Date().toISOString(),
        });
        cb(null, 'Guardada na caixa local');
      });
    },
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return {
    port: server.server.address().port,
    host,
    user,
    pass,
    messages,
    clear: () => {
      messages.length = 0;
      attempts.clear();
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

// npm run caixa → sobe a caixa na porta 2525 e mostra o que chega.
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('caixa-local.mjs')) {
  const inbox = await startInbox({ port: Number(process.env.CAIXA_PORT) || 2525 });
  console.log(`Caixa local em smtp://${inbox.host}:${inbox.port} (usuário "${inbox.user}", senha "${inbox.pass}").`);
  console.log('No .env: SMTP_HOST=127.0.0.1  SMTP_PORT=2525  SMTP_SECURE=false  SMTP_USER=teste  SMTP_PASS=senha-de-teste');
  let shown = 0;
  setInterval(() => {
    for (; shown < inbox.messages.length; shown++) {
      const m = inbox.messages[shown];
      console.log(`→ ${m.to.join(', ')}  "${m.subject}"${m.attachments.length ? `  📎 ${m.attachments.map((a) => a.filename).join(', ')}` : ''}`);
    }
  }, 300);
}
