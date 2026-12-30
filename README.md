![Remessa — envio de e-mails em massa](.github/banner.png)

# Remessa — envio de e-mails em massa

[![Testes](https://github.com/CodeWhispering/email-automation/actions/workflows/testes.yml/badge.svg)](https://github.com/CodeWhispering/email-automation/actions/workflows/testes.yml)

O Remessa manda e-mails personalizados para uma lista que vem de uma planilha: boletos do mês, aviso de recesso, cobrança, newsletter de clientes. A mensagem usa os campos da planilha, como `Olá, {nome}!`, e **cada pessoa pode receber o próprio anexo** (o boleto dela, por exemplo).

O envio respeita um **ritmo por minuto** e pode ser **agendado**. O Remessa **tenta de novo** quando a caixa do destinatário está cheia, registra o que aconteceu com cada e-mail e oferece **descadastro com um clique**, que também aparece no botão "Cancelar inscrição" do Gmail e do Outlook.

Funciona com qualquer servidor SMTP: Gmail, Microsoft 365 ou um provedor de envio. A senha fica **só no `.env`**: não passa pelo painel e não vai para o banco. Para testar **sem mandar e-mail para ninguém**, há uma caixa de entrada local.

![Remessa — novo envio com a planilha de exemplo, as linhas que ficaram de fora e a prévia do e-mail de cada destinatário](screenshots/desktop.png)

## Como funciona

1. **Planilha**: CSV exportado do Excel ou do sistema, em UTF-8 ou "ANSI", separado por `;` ou `,`. O Remessa acha sozinho a coluna de e-mail e a de anexo. Antes de enviar, ele mostra **quem fica de fora e por quê**:
   - endereço inválido, com dica de erro de digitação: `gmail.co` → *não seria gmail.com?*;
   - e-mail repetido, apontando a linha da primeira vez;
   - pessoa que se descadastrou;
   - anexo que não está na pasta.
2. **Mensagem**:
   - Os campos entram com um clique: `{nome}`, `{valor}`, `{vencimento}`… Para usar um texto quando a célula está vazia, escreva `{empresa|sua empresa}`.
   - Um campo que não existe na planilha é recusado com sugestão: `{nmoe}` → *não seria {nome}?*.
   - Destinatários com algum campo vazio são avisados antes do envio.
   - `**texto**` sai em negrito e os links viram clicáveis.
   - O que vem da planilha é escapado no HTML: um nome com `<b>` aparece como texto.
3. **Prévia**: mostra o e-mail **de cada destinatário**, com assunto, anexo e corpo, e dá para passar um por um. Também é possível **mandar um teste** para o seu e-mail com os dados de qualquer pessoa da lista.
4. **Envio**: começa agora ou na data agendada, no ritmo escolhido. Gmail aceita cerca de 20 por minuto e 500 por dia; provedores de envio aceitam bem mais.

Durante o envio:

| Situação | O que acontece |
|---|---|
| Caixa cheia, servidor ocupado, limite atingido (4xx), conexão caiu | **Tenta de novo** 1, 5 e 15 minutos depois. Depois disso, marca como falha |
| Caixa não existe, endereço recusado (5xx) | **Falha na hora**, com a resposta do servidor no registro |
| Senha do SMTP errada | Mensagem clara. Depois de arrumar o `.env`, **"Reenviar falhas"** põe as falhas de volta na fila |
| Pessoa se descadastra no meio do envio | É **pulada** quando chega a vez dela |
| Servidor reinicia no meio do envio | A fila fica no banco (SQLite) e **continua de onde parou** |
| Pausar, retomar, cancelar | Cancelar não apaga o que já saiu; o resto fica como "não enviado" |

O **registro** mostra, para cada linha da planilha, a situação, o número de tentativas, quando saiu, a resposta do servidor SMTP e o ID da mensagem. Ele é exportado em CSV para o Excel, junto com as linhas que ficaram de fora.

## Descadastro

Com `PUBLIC_URL` configurado, cada e-mail sai com:

- um link **assinado (HMAC)** no rodapé. Ninguém consegue descadastrar outra pessoa trocando o endereço no link;
- os cabeçalhos `List-Unsubscribe` e `List-Unsubscribe-Post`, que o Gmail e o Outlook usam para o botão "Cancelar inscrição" (RFC 8058, exigido pelo Gmail de quem envia muito).

Só **abrir** o link não descadastra, porque antivírus e prévias de e-mail abrem links sozinhos: a página pede a confirmação. O pedido de um clique (POST) do Gmail também é aceito.

Os descadastros ficam de fora de todos os envios, inclusive dos que já estão na fila. Eles podem ser exportados e adicionados à mão, por exemplo quando a pessoa pede por telefone.

**Na internet, exponha só a rota `/descadastrar`.** O painel deve ficar local ou protegido com `ADMIN_KEY`.

## Como rodar

> **No Windows:** dois cliques em `iniciar.bat` instalam as dependências (só na primeira vez) e abrem o projeto com os dados de demonstração.

```bash
npm install
npm run build
cp .env.example .env      # preencha o SMTP (veja abaixo)
npm start                 # http://localhost:3024
```

**Testar sem mandar nada de verdade.** Duas opções:

```bash
npm run demo              # painel em :3024 + caixa local em :3026, com histórico de exemplo
npm run caixa             # só a caixa local (SMTP na porta 2525) para usar com o seu .env
```

A caixa local é um servidor SMTP de mentira, que guarda os e-mails na memória e mostra o que chegou. Ela também simula problemas:

- `@caixa-cheia.test` recusa duas vezes e aceita na terceira;
- `@inexistente.test` dá caixa inexistente.

A planilha de exemplo (`public/exemplos/clientes.csv`) e os "boletos" em `exemplos/anexos` são **fictícios**.

### SMTP no `.env`

| Provedor | `SMTP_HOST` | Porta | Observação |
|---|---|---|---|
| Gmail / Google Workspace | `smtp.gmail.com` | 587 | Precisa de uma **senha de app** (Conta Google → Segurança, com verificação em duas etapas) |
| Outlook / Microsoft 365 | `smtp.office365.com` | 587 | O administrador pode precisar liberar o SMTP autenticado |
| Brevo, Mailgun, Amazon SES… | o que o painel deles informar | 587 ou 465 | Indicado para volume. Configure SPF e DKIM do seu domínio |

`MAIL_FROM` é o remetente (`"Sua Empresa <contato@suaempresa.com.br>"`), e `MAIL_REPLY_TO` define para onde vão as respostas. O botão **Testar conexão**, na página Configuração, confere o login sem enviar nada.

Outras variáveis estão no `.env.example`:

- `ANEXOS_DIR`: pasta dos anexos. Nada fora dela pode ser anexado, nem com `../`, e cada anexo tem no máximo 10 MB;
- `ADMIN_KEY`: chave do painel;
- `UNSUBSCRIBE_SECRET`: segredo dos links. Se ficar vazio, é gerado em `data/segredo.key`, que fica fora do git;
- `PORT`, `HOST`, `DATA_DIR`.

## API

Todas as rotas `/api/…` exigem o cabeçalho `X-Api-Key` quando `ADMIN_KEY` está definida.

| Método e rota | Para |
|---|---|
| `GET /api/config` · `POST /api/config/verify` | Configuração (sem a senha) e teste de login no SMTP |
| `POST /api/preview` | Analisa a planilha e devolve a prévia de um destinatário (`index`), sem gravar |
| `POST /api/test` | Manda um teste para `to` com os dados de um destinatário |
| `GET/POST /api/campaigns` · `GET/DELETE /api/campaigns/:id` | Envios |
| `POST /api/campaigns/:id/pause` · `resume` · `cancel` · `retry` | Controle do envio |
| `GET /api/campaigns/:id/messages?status=` | Registro (pendente, tentando, enviado, falhou, ignorado) |
| `GET /api/campaigns/:id/registro.csv` | Registro para o Excel |
| `GET/POST /api/unsubscribes` · `DELETE /api/unsubscribes/:email` · `GET /api/unsubscribes.csv` | Descadastros |
| `GET/POST /descadastrar?e=…&t=…` | Página pública e o "um clique" |

## Tecnologias

- **Node.js 22.13+**:
  - `node:sqlite` guarda a fila, o registro e os descadastros;
  - `node:http` e `node:crypto` (HMAC dos links).
- **Nodemailer** (MIT-0) para o SMTP, com pool de conexões e TLS/STARTTLS.
- Regras puras e testadas à parte:
  - `server/shared/template.js`: campos, prévia, HTML seguro;
  - `server/shared/recipients.js`: e-mails, repetidos, anexos.
- Painel em JavaScript sem framework, com **Vite**. Fontes Petrona, Lexend e Ubuntu Mono (Fontsource).
- Testes com **Vitest** e **jsdom**. Em desenvolvimento, **smtp-server** e **mailparser** (MIT) fazem a caixa local.

## Estrutura

```
email-automation/
├── server/
│   ├── store.js           # Envios, fila, registro e descadastros (SQLite)
│   ├── sender.js          # O carteiro: ritmo, agendamento, novas tentativas
│   ├── mailer.js          # SMTP (Nodemailer), erros temporários × permanentes
│   ├── unsubscribe.js     # Links assinados e a página pública
│   ├── attachments.js     # Anexos só da pasta configurada
│   ├── shared/            # template.js · recipients.js · csv.js · report.js (puros)
│   └── app.js · index.js · http.js · db.js
├── scripts/
│   ├── caixa-local.mjs    # SMTP de mentira para testar (npm run caixa)
│   ├── demo.mjs           # Demonstração completa (npm run demo)
│   └── gerar-anexos.mjs   # Boletos fictícios de exemplo
├── src/                   # Painel
├── public/exemplos/       # Planilha de clientes fictícios
├── exemplos/anexos/       # Boletos fictícios (PDF)
└── tests/
```

## Testes

```bash
npm test
```

40 testes. Os envios são **de verdade, por SMTP**, para a caixa local, sem simular o envio. As frentes cobertas:

- **Regras**:
  - campos com texto alternativo e chaves literais;
  - campo inexistente com sugestão;
  - **HTML escapado**, negrito e links;
  - rodapé de descadastro;
  - e-mails inválidos com dica de digitação;
  - repetidos, descadastrados e anexos que não existem;
  - **link de descadastro adulterado recusado**;
  - configuração SMTP sem expor a senha;
  - erro temporário × permanente;
  - **anexo fora da pasta recusado**.
- **Carteiro** (relógio controlado):
  - anexo, cabeçalhos `List-Unsubscribe` e dados escapados no e-mail que chegou;
  - **ritmo de 30 por minuto**;
  - **caixa cheia entrando na 3ª tentativa**;
  - caixa inexistente falhando na hora;
  - reenviar falhas;
  - descadastro no meio do envio;
  - agendado, pausar, retomar e cancelar;
  - **fila sobrevivendo a reiniciar o servidor**.
- **API** (servidor real):
  - prévia;
  - **teste só para o endereço de teste**;
  - envio completo com registro CSV;
  - **página de descadastro que não descadastra só por abrir**;
  - um clique do Gmail;
  - descadastros manuais;
  - chave de administrador;
  - sem SMTP configurado.
- **Painel (jsdom)**:
  - planilha de exemplo e linhas de fora;
  - erro de campo, inserir campo no cursor;
  - prévia andando entre destinatários;
  - envio de teste;
  - envio até "Concluído" com falha e nova tentativa;
  - agendar e cancelar com confirmação;
  - descadastros;
  - teste de conexão.

## Capturas de tela

As capturas vêm do `npm run demo`: clientes fictícios e a caixa local no lugar de um servidor de verdade. O histórico de novembro foi enviado de verdade para essa caixa.

| Enviando | Registro de um envio | E-mail recebido | Celular |
|---|---|---|---|
| ![Envio em andamento](screenshots/sending.png) | ![Registro com uma falha e uma nova tentativa](screenshots/campaign.png) | ![E-mail na caixa local, com anexo e List-Unsubscribe](screenshots/inbox.png) | ![Registro no celular](screenshots/mobile.png) |

## Licença

MIT
