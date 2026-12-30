import '@fontsource/petrona/600.css';
import '@fontsource/petrona/800.css';
import '@fontsource/lexend/400.css';
import '@fontsource/lexend/500.css';
import '@fontsource/lexend/600.css';
import '@fontsource/ubuntu-mono/400.css';
import './style.css';

import { ApiError, download, get, onKeyNeeded, request } from './lib/api.js';
import { $, $$, closeDialog, fail, fill, fullTime, h, openDialog, relTime, showFieldErrors, toast } from './lib/dom.js';

const STATUS = {
  agendado: ['Agendado', 'wait'],
  enviando: ['Enviando', 'live'],
  pausado: ['Pausado', 'wait'],
  concluido: ['Concluído', 'ok'],
  cancelado: ['Cancelado', 'off'],
};
const MSG_STATUS = { pendente: 'Na fila', enviado: 'Enviado', falhou: 'Falhou', ignorado: 'Não enviado' };
const n = (x) => Number(x ?? 0).toLocaleString('pt-BR');
const plural = (x, one, many) => `${n(x)} ${x === 1 ? one : many}`;
const bytes = (b) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} MB`);
const debounce = (fn, ms) => {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
};
let refreshTimer = null;
let config = null;

// ───────────────────────── chave de administrador ─────────────────────────
onKeyNeeded(
  (message) =>
    new Promise((resolve) => {
      const form = h(
        'form',
        { class: 'form', onsubmit: (e) => (e.preventDefault(), closeDialog(), resolve(new FormData(form).get('key').trim() || null)) },
        h('h2', {}, 'Chave de administrador'),
        h('p', { class: 'muted' }, 'Este Remessa está protegido. Informe a ADMIN_KEY configurada no servidor.'),
        message ? h('p', { class: 'error', role: 'alert' }, message) : '',
        h('label', { class: 'field' }, h('span', {}, 'Chave'), h('input', { name: 'key', type: 'password', autocomplete: 'current-password', required: true, id: 'admin-key' })),
        h('div', { class: 'dialog__actions' }, h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => (closeDialog(), resolve(null)) }, 'Cancelar'), h('button', { class: 'btn' }, 'Entrar')),
      );
      openDialog(form);
      $('#admin-key').focus();
    }),
);

const badge = (status) => h('span', { class: `badge badge--${STATUS[status][1]}` }, STATUS[status][0]);

function progress(c) {
  const done = c.counts.enviado + c.counts.falhou + c.counts.ignorado;
  const pct = c.counts.total ? (done / c.counts.total) * 100 : 0;
  const ok = c.counts.total ? (c.counts.enviado / c.counts.total) * 100 : 0;
  return h(
    'div',
    { class: 'bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(c.counts.total), 'aria-valuenow': String(done), 'aria-label': `${n(done)} de ${n(c.counts.total)} processados` },
    h('span', { class: 'bar__ok', style: { width: `${ok}%` } }),
    h('span', { class: 'bar__other', style: { width: `${pct - ok}%` } }),
  );
}

// ───────────────────────── lista de envios ─────────────────────────
async function showList(main) {
  const { campaigns } = await get('/api/campaigns');
  fill(
    main,
    h('header', { class: 'page__head' }, h('div', {}, h('h1', {}, 'Envios'), h('p', { class: 'muted' }, campaigns.length ? `${plural(campaigns.length, 'envio', 'envios')} · ${n(campaigns.reduce((s, c) => s + c.counts.enviado, 0))} e-mails entregues ao servidor` : 'Nenhum envio ainda.')), h('a', { class: 'btn', href: '#/novo', id: 'new-campaign' }, '+ Novo envio')),
    campaigns.length
      ? h(
          'ul',
          { class: 'campaigns', id: 'campaigns' },
          campaigns.map((c) =>
            h(
              'li',
              { class: 'campaign', dataset: { id: c.id } },
              h('a', { class: 'campaign__link', href: `#/envio/${c.id}` }, h('span', { class: 'campaign__name' }, c.name), h('span', { class: 'campaign__subject' }, c.subject)),
              badge(c.status),
              h('div', { class: 'campaign__progress' }, progress(c), h('span', { class: 'small muted' }, `${n(c.counts.enviado)} de ${n(c.counts.total)} enviados${c.counts.falhou ? ` · ${n(c.counts.falhou)} falharam` : ''}`)),
              h('span', { class: 'small muted campaign__when' }, c.status === 'agendado' ? `sai ${fullTime(c.scheduledAt)}` : c.finishedAt ? `terminou ${relTime(c.finishedAt)}` : `criado ${relTime(c.createdAt)}`),
            ),
          ),
        )
      : h('div', { class: 'empty' }, h('h2', {}, 'Mande o primeiro envio'), h('p', {}, 'Suba uma planilha (CSV) com os e-mails, escreva a mensagem com campos como {nome} e acompanhe a entrega de cada um.'), h('a', { class: 'btn', href: '#/novo' }, 'Criar envio')),
  );
  if (campaigns.some((c) => c.status === 'enviando')) refreshTimer = setTimeout(() => route(), 2000);
}

// ───────────────────────── novo envio ─────────────────────────
let previewSeq = 0;
const draft = { csv: '', fileName: '', emailColumn: '', attachmentColumn: '', name: '', subject: '', body: '', index: 0, when: 'agora', scheduledAt: '', rate: 20, testTo: '' };

async function showNew(main) {
  let last = null;
  const field = (name, label, control, hint) => h('label', { class: 'field', dataset: { for: name } }, h('span', {}, label), control, hint ? h('small', { class: 'muted' }, hint) : '', h('small', { class: 'error', 'data-error': name }));
  const input = (name, attrs = {}) => h('input', { name, id: `f-${name}`, value: draft[name] ?? '', autocomplete: 'off', oninput: (e) => ((draft[name] = e.target.value), refresh()), ...attrs });
  const body = h('textarea', { name: 'body', id: 'f-body', rows: '12', oninput: (e) => ((draft.body = e.target.value), refresh()) }, draft.body);
  const emailSel = h('select', { name: 'emailColumn', id: 'f-emailColumn', onchange: (e) => ((draft.emailColumn = e.target.value), refresh()) });
  const attachSel = h('select', { name: 'attachmentColumn', id: 'f-attachmentColumn', onchange: (e) => ((draft.attachmentColumn = e.target.value), refresh()) });
  const fileInput = h('input', { type: 'file', id: 'csv-file', accept: '.csv,.txt,text/csv', hidden: true, onchange: (e) => loadFile(e.target.files[0]) });
  const report = h('div', { class: 'report', id: 'report', 'aria-live': 'polite' });
  const chips = h('div', { class: 'chips', id: 'field-chips' });
  const previewBox = h('div', { class: 'preview', id: 'preview' });
  let lastFocus = body;

  async function loadFile(file) {
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) return toast('Planilha grande demais (máximo de 8 MB).');
    const buf = new Uint8Array(await file.arrayBuffer());
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      text = new TextDecoder('windows-1252').decode(buf); // CSV salvo pelo Excel em "ANSI"
    }
    setCsv(text.replace(/^﻿/, ''), file.name);
  }
  function setCsv(text, name) {
    Object.assign(draft, { csv: text, fileName: name, emailColumn: '', attachmentColumn: '', index: 0 });
    $('#csv-name').textContent = name;
    refresh(true);
  }
  function insertField(col) {
    const el = lastFocus;
    const token = `{${col}}`;
    const start = el.selectionStart ?? el.value.length;
    el.value = el.value.slice(0, start) + token + el.value.slice(el.selectionEnd ?? start);
    el.focus();
    el.setSelectionRange?.(start + token.length, start + token.length);
    draft[el.name] = el.value;
    refresh();
  }

  const refresh = debounce(async () => {
    if (!draft.csv) {
      fill(report, h('p', { class: 'muted' }, 'Suba a planilha com uma coluna de e-mail. As outras colunas viram campos para a mensagem: {nome}, {valor}…'));
      fill(previewBox, h('p', { class: 'muted preview__empty' }, 'A prévia aparece aqui, com os dados de cada destinatário.'));
      return;
    }
    const seq = ++previewSeq;
    let p;
    try {
      p = await request('/api/preview', { method: 'POST', body: { csv: draft.csv, emailColumn: draft.emailColumn, attachmentColumn: draft.attachmentColumn, subject: draft.subject, body: draft.body, index: draft.index } }).then((r) => r.data);
    } catch (error) {
      return fail(error);
    }
    // Uma resposta antiga que chegou depois da nova não pode sobrescrever a prévia.
    if (seq !== previewSeq || !document.contains(previewBox)) return;
    last = p;
    // colunas
    if (p.columns.length) {
      fill(emailSel, p.columns.map((c) => h('option', { value: c, selected: c === p.emailColumn }, c)));
      fill(attachSel, h('option', { value: '' }, 'Sem anexo'), p.columns.map((c) => h('option', { value: c, selected: c === p.attachmentColumn }, c)));
      draft.emailColumn = p.emailColumn ?? '';
      fill(chips, p.columns.map((c) => h('button', { type: 'button', class: 'chip', dataset: { field: c }, onclick: () => insertField(c) }, `{${c}}`)));
    }
    const form = $('#new-form');
    for (const node of $$('[data-error]', form)) node.textContent = '';
    for (const [k, msg] of Object.entries(p.errors ?? {})) {
      const slot = $(`[data-error="${k}"]`, form);
      if (slot && !(k === 'subject' && !draft.subject) && !(k === 'body' && !draft.body)) slot.textContent = msg;
    }
    fill(
      report,
      p.columns.length > 0 && [
        h(
          'p',
          { class: 'report__line' },
          h('strong', {}, plural(p.recipients, 'destinatário', 'destinatários')),
          ` de ${plural(p.rows, 'linha', 'linhas')}`,
          p.attachmentsTotal ? ` · anexos: ${bytes(p.attachmentsTotal)}` : '',
        ),
        p.skippedCount > 0 &&
          h(
            'details',
            { class: 'report__box report__box--bad', id: 'skipped' },
            h('summary', {}, `${plural(p.skippedCount, 'linha fica', 'linhas ficam')} de fora`),
            h('ul', {}, p.skipped.map((s) => h('li', {}, h('span', { class: 'mono' }, `linha ${s.line}`), ` ${s.email || '(vazio)'} — ${s.reason}`))),
          ),
        p.warningsCount > 0 &&
          h(
            'details',
            { class: 'report__box report__box--warn', id: 'warnings' },
            h('summary', {}, `${plural(p.warningsCount, 'destinatário', 'destinatários')} com campo vazio`),
            h('p', { class: 'small muted' }, 'O campo sai em branco. Para usar um texto no lugar, escreva {campo|texto}, por exemplo {empresa|sua empresa}.'),
            h('ul', {}, p.warnings.map((w) => h('li', {}, h('span', { class: 'mono' }, `linha ${w.line}`), ` ${w.email}: ${w.fields.map((f) => `{${f}}`).join(', ')}`))),
          ),
      ],
    );
    renderPreview(p);
  }, 300);

  /** Anda entre os destinatários na hora (cliques rápidos somam), e a prévia vem logo depois. */
  function step(delta, total) {
    draft.index = Math.min(Math.max(0, draft.index + delta), total - 1);
    $('#recipient-pos').textContent = `${n(draft.index + 1)} de ${n(total)}`;
    $('#prev-recipient').disabled = draft.index === 0;
    $('#next-recipient').disabled = draft.index >= total - 1;
    refresh();
  }

  function renderPreview(p) {
    draft.index = p.index;
    if (!p.preview) return fill(previewBox, h('p', { class: 'muted preview__empty' }, 'Sem destinatário válido para mostrar.'));
    const pv = p.preview;
    const frame = h('iframe', { class: 'preview__frame', title: 'Prévia do e-mail', sandbox: '', srcdoc: pv.html });
    fill(
      previewBox,
      h(
        'div',
        { class: 'preview__nav' },
        h('button', { type: 'button', class: 'btn btn--ghost btn--small', id: 'prev-recipient', 'aria-label': 'Destinatário anterior', disabled: p.index === 0, onclick: () => step(-1, p.recipients) }, '‹'),
        h('span', { id: 'recipient-pos' }, `${n(p.index + 1)} de ${n(p.recipients)}`),
        h('button', { type: 'button', class: 'btn btn--ghost btn--small', id: 'next-recipient', 'aria-label': 'Próximo destinatário', disabled: p.index >= p.recipients - 1, onclick: () => step(1, p.recipients) }, '›'),
      ),
      h(
        'dl',
        { class: 'preview__head' },
        h('div', {}, h('dt', {}, 'Para'), h('dd', { id: 'pv-to' }, pv.to, h('span', { class: 'muted small' }, ` · linha ${pv.line}`))),
        h('div', {}, h('dt', {}, 'Assunto'), h('dd', { id: 'pv-subject' }, pv.subject || h('em', { class: 'muted' }, '(sem assunto)'))),
        pv.attachment && h('div', {}, h('dt', {}, 'Anexo'), h('dd', { id: 'pv-attachment' }, `📎 ${pv.attachment.name} (${bytes(pv.attachment.size)})`)),
      ),
      pv.missing.length > 0 && h('p', { class: 'note note--warn', id: 'pv-missing' }, `Vazio para esta pessoa: ${pv.missing.map((m) => `{${m}}`).join(', ')}`),
      frame,
      !config?.unsubscribe && h('p', { class: 'small muted' }, 'Sem PUBLIC_URL no .env, os e-mails saem sem o link de descadastro.'),
    );
  }

  const whenNow = h('input', { type: 'radio', name: 'when', value: 'agora', id: 'when-now', checked: draft.when === 'agora', onchange: () => ((draft.when = 'agora'), (schedule.disabled = true)) });
  const whenLater = h('input', { type: 'radio', name: 'when', value: 'agendar', id: 'when-later', checked: draft.when === 'agendar', onchange: () => ((draft.when = 'agendar'), (schedule.disabled = false), schedule.focus()) });
  const schedule = h('input', { type: 'datetime-local', name: 'scheduledAt', id: 'f-scheduledAt', value: draft.scheduledAt, disabled: draft.when !== 'agendar', onchange: (e) => (draft.scheduledAt = e.target.value) });

  async function sendTest() {
    const btn = $('#send-test');
    btn.disabled = true;
    try {
      const r = await request('/api/test', { method: 'POST', body: { csv: draft.csv, emailColumn: draft.emailColumn, attachmentColumn: draft.attachmentColumn, subject: draft.subject, body: draft.body, index: draft.index, to: draft.testTo } }).then((x) => x.data);
      const out = $('#test-result');
      out.className = `note ${r.ok ? 'note--ok' : 'note--bad'}`;
      out.textContent = r.message;
    } catch (error) {
      if (!showFieldErrors($('#new-form'), error)) fail(error);
    } finally {
      btn.disabled = false;
    }
  }

  async function submit(e) {
    e.preventDefault();
    const btn = $('#create');
    btn.disabled = true;
    try {
      const scheduledAt = draft.when === 'agendar' ? (draft.scheduledAt ? new Date(draft.scheduledAt).toISOString() : 'invalida') : null;
      const { data } = await request('/api/campaigns', { method: 'POST', body: { name: draft.name, subject: draft.subject, body: draft.body, csv: draft.csv, emailColumn: draft.emailColumn, attachmentColumn: draft.attachmentColumn || null, rate: draft.rate, scheduledAt } });
      Object.assign(draft, { csv: '', fileName: '', name: '', subject: '', body: '', index: 0, when: 'agora', scheduledAt: '' });
      toast(data.status === 'agendado' ? `Envio agendado para ${fullTime(data.scheduledAt)}.` : `Enviando para ${plural(data.counts.total, 'pessoa', 'pessoas')}.`);
      location.hash = `#/envio/${data.id}`;
    } catch (error) {
      if (!showFieldErrors($('#new-form'), error)) fail(error);
      else $('#new-form [data-error]:not(:empty)')?.closest('.field')?.querySelector('input,textarea,select')?.focus();
    } finally {
      btn.disabled = false;
    }
  }

  fill(
    main,
    h('header', { class: 'page__head' }, h('div', {}, h('h1', {}, 'Novo envio'), h('p', { class: 'muted' }, 'Planilha, mensagem e quando enviar. Nada sai antes de você clicar em "Criar envio".'))),
    !config?.smtp.configured && h('p', { class: 'note note--bad', role: 'alert' }, h('strong', {}, 'O SMTP não está configurado. '), 'Dá para montar e conferir a mensagem, mas para enviar preencha SMTP_HOST, MAIL_FROM e a senha no .env (veja Configuração).'),
    h(
      'form',
      { class: 'compose', id: 'new-form', novalidate: true, onsubmit: submit },
      h(
        'div',
        { class: 'compose__main' },
        h(
          'section',
          { class: 'step' },
          h('h2', { class: 'step__title' }, h('span', { class: 'step__n' }, '1'), 'Destinatários'),
          h(
            'div',
            { class: 'upload' },
            h('label', { class: 'btn btn--ghost', for: 'csv-file' }, 'Escolher planilha (CSV)'),
            fileInput,
            h('span', { id: 'csv-name', class: 'muted' }, draft.fileName || 'nenhuma escolhida'),
            h('button', { type: 'button', class: 'btn btn--link', id: 'use-sample', onclick: async () => setCsv(await (await fetch('./exemplos/clientes.csv')).text(), 'clientes.csv (exemplo)') }, 'usar a planilha de exemplo'),
          ),
          h('small', { class: 'error', 'data-error': 'csv' }),
          h('div', { class: 'grid2' }, field('emailColumn', 'Coluna do e-mail', emailSel), field('attachmentColumn', 'Coluna do anexo', attachSel, config ? `Arquivos da pasta ${config.attachmentsDir}` : '')),
          report,
        ),
        h(
          'section',
          { class: 'step' },
          h('h2', { class: 'step__title' }, h('span', { class: 'step__n' }, '2'), 'Mensagem'),
          field('name', 'Nome do envio (só você vê)', input('name', { placeholder: 'Ex.: Boletos de dezembro' })),
          field('subject', 'Assunto', input('subject', { placeholder: 'Ex.: {nome}, seu boleto de dezembro', onfocus: (e) => (lastFocus = e.target) })),
          h('div', { class: 'field' }, h('span', {}, 'Campos da planilha'), chips, h('small', { class: 'muted' }, 'Clique para inserir onde está o cursor. **texto** sai em negrito; links viram clicáveis.')),
          field('body', 'Mensagem', body),
        ),
        h(
          'section',
          { class: 'step' },
          h('h2', { class: 'step__title' }, h('span', { class: 'step__n' }, '3'), 'Envio'),
          h('fieldset', { class: 'when' }, h('legend', {}, 'Quando'), h('label', { class: 'radio' }, whenNow, ' Agora'), h('label', { class: 'radio' }, whenLater, ' Agendar para'), schedule, h('small', { class: 'error', 'data-error': 'scheduledAt' })),
          field('rate', 'E-mails por minuto', input('rate', { type: 'number', min: '1', max: '600', inputmode: 'numeric', style: { maxWidth: '120px' } }), 'Gmail aceita cerca de 20/min e 500/dia; provedores de envio aceitam bem mais. Ir devagar evita bloqueio por spam.'),
          h(
            'div',
            { class: 'test' },
            field('to', 'Enviar um teste para', h('input', { name: 'to', id: 'f-to', type: 'email', value: draft.testTo, placeholder: 'seu@email.com', oninput: (e) => (draft.testTo = e.target.value) })),
            h('button', { type: 'button', class: 'btn btn--ghost', id: 'send-test', onclick: sendTest }, 'Enviar teste'),
          ),
          h('p', { id: 'test-result', 'aria-live': 'polite' }),
          h('div', { class: 'compose__actions' }, h('button', { type: 'submit', class: 'btn btn--big', id: 'create' }, 'Criar envio')),
        ),
      ),
      h('aside', { class: 'compose__side' }, h('h2', { class: 'side__title' }, 'Prévia'), previewBox),
    ),
  );
  body.addEventListener('focus', () => (lastFocus = body));
  if (draft.csv) $('#csv-name').textContent = draft.fileName;
  refresh();
  void last;
}

// ───────────────────────── detalhe do envio ─────────────────────────
const detailState = { filter: '' };

async function showCampaign(main, id) {
  const [c, { messages }] = await Promise.all([get(`/api/campaigns/${id}`), get(`/api/campaigns/${id}/messages?limit=1000${detailState.filter ? `&status=${detailState.filter}` : ''}`)]);
  const act = (label, path, attrs = {}) =>
    h(
      'button',
      {
        type: 'button',
        class: 'btn btn--ghost',
        ...attrs,
        onclick: async () => {
          if (attrs.confirm && !(await confirmDialog(attrs.confirm))) return;
          try {
            const { data } = await request(`/api/campaigns/${id}/${path}`, { method: 'POST' });
            if (path === 'retry') toast(data.requeued ? `${plural(data.requeued, 'mensagem voltou', 'mensagens voltaram')} para a fila.` : 'Nenhuma falha para reenviar.');
            route();
          } catch (error) {
            fail(error);
          }
        },
      },
      label,
    );
  const k = c.counts;
  const filters = [
    ['', 'Todos', k.total],
    ['enviado', 'Enviados', k.enviado],
    ['pendente', 'Na fila', k.pendente],
    ['tentando', 'Tentando de novo', k.tentando],
    ['falhou', 'Falharam', k.falhou],
    ['ignorado', 'Não enviados', k.ignorado],
  ];
  const statusText = (m) => (m.status === 'pendente' && m.attempts ? `Tentando de novo ${m.nextTryAt ? relTime(m.nextTryAt) : ''}` : MSG_STATUS[m.status]);
  fill(
    main,
    h(
      'header',
      { class: 'page__head' },
      h('div', {}, h('p', { class: 'crumb' }, h('a', { href: '#/' }, 'Envios'), ' /'), h('h1', { id: 'campaign-name' }, c.name, ' ', badge(c.status)), h('p', { class: 'muted' }, c.status === 'agendado' ? `Sai ${fullTime(c.scheduledAt)} · ${c.rate} por minuto` : `${c.rate} por minuto${c.startedAt ? ` · começou ${fullTime(c.startedAt)}` : ''}${c.finishedAt ? ` · terminou ${fullTime(c.finishedAt)}` : ''}`)),
      h(
        'div',
        { class: 'page__actions' },
        ['enviando', 'agendado'].includes(c.status) && act('Pausar', 'pause', { id: 'pause' }),
        c.status === 'pausado' && act('Retomar', 'resume', { id: 'resume' }),
        k.falhou > 0 && c.status !== 'cancelado' && act(`Reenviar ${plural(k.falhou, 'falha', 'falhas')}`, 'retry', { id: 'retry' }),
        ['enviando', 'agendado', 'pausado'].includes(c.status) && act('Cancelar', 'cancel', { id: 'cancel', class: 'btn btn--danger', confirm: `Cancelar "${c.name}"? As ${n(k.pendente)} mensagens que ainda não saíram não serão enviadas.` }),
        h('button', { type: 'button', class: 'btn btn--ghost', id: 'export-log', onclick: () => download(`/api/campaigns/${id}/registro.csv`, `envio-${id}-registro.csv`).catch(fail) }, 'Registro (.csv)'),
      ),
    ),
    h('div', { class: 'progress-block' }, progress(c), h('p', { class: 'small muted' }, `${n(k.enviado + k.falhou + k.ignorado)} de ${n(k.total)} processados`)),
    h(
      'div',
      { class: 'stats' },
      [
        ['Enviados', k.enviado, 'ok'],
        ['Na fila', k.pendente - k.tentando, ''],
        ['Tentando de novo', k.tentando, 'warn'],
        ['Falharam', k.falhou, 'bad'],
        ['Fora da lista', c.skipped.length, 'off'],
      ].map(([label, v, tone]) => h('div', { class: `stat stat--${tone}` }, h('span', { class: 'stat__n' }, n(v)), h('span', { class: 'stat__label' }, label))),
    ),
    h(
      'details',
      { class: 'template' },
      h('summary', {}, 'Mensagem usada'),
      h('p', {}, h('strong', {}, 'Assunto: '), c.subject),
      h('pre', { class: 'template__body' }, c.body),
    ),
    c.skipped.length > 0 && h('details', { class: 'report__box report__box--bad' }, h('summary', {}, `${plural(c.skipped.length, 'linha ficou', 'linhas ficaram')} fora da lista`), h('ul', {}, c.skipped.map((s) => h('li', {}, h('span', { class: 'mono' }, `linha ${s.line}`), ` ${s.email || '(vazio)'} — ${s.reason}`)))),
    h(
      'div',
      { class: 'tabs', role: 'group', 'aria-label': 'Filtrar' },
      filters.map(([v, label, count]) => h('button', { type: 'button', class: 'tab', 'aria-pressed': String(detailState.filter === v), dataset: { filter: v || 'todos' }, onclick: () => ((detailState.filter = v), route()) }, `${label} `, h('b', {}, n(count)))),
    ),
    messages.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            { class: 'log', id: 'log' },
            h('thead', {}, h('tr', {}, h('th', {}, 'Linha'), h('th', {}, 'E-mail'), h('th', {}, 'Situação'), h('th', {}, 'Quando'), h('th', {}, 'Detalhe'))),
            h(
              'tbody',
              {},
              messages.map((m) =>
                h(
                  'tr',
                  { dataset: { status: m.status === 'pendente' && m.attempts ? 'tentando' : m.status } },
                  h('td', { class: 'mono' }, m.line),
                  h('td', {}, m.email, m.attachment && h('span', { class: 'muted small' }, ` 📎 ${m.attachment}`)),
                  h('td', {}, h('span', { class: `dot dot--${m.status === 'pendente' && m.attempts ? 'tentando' : m.status}` }), statusText(m), m.attempts > 1 ? h('span', { class: 'muted small' }, ` (${m.attempts} tentativas)`) : ''),
                  h('td', { class: 'small' }, m.sentAt ? fullTime(m.sentAt) : ''),
                  h('td', { class: 'small detail' }, m.error ?? m.response ?? ''),
                ),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted empty-row' }, 'Nada nesta lista.'),
  );
  if (['enviando', 'agendado'].includes(c.status) || k.tentando) refreshTimer = setTimeout(() => route(), 2000);
}

function confirmDialog(message) {
  return new Promise((resolve) => {
    openDialog(
      h('h2', {}, 'Confirmar'),
      h('p', {}, message),
      h('div', { class: 'dialog__actions' }, h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => (closeDialog(), resolve(false)) }, 'Voltar'), h('button', { type: 'button', class: 'btn btn--danger', id: 'confirm-yes', onclick: () => (closeDialog(), resolve(true)) }, 'Sim, cancelar')),
    );
  });
}

// ───────────────────────── descadastros ─────────────────────────
async function showUnsubscribes(main) {
  const { unsubscribes } = await get('/api/unsubscribes');
  const how = { link: 'Link do e-mail', 'um-clique': 'Botão do Gmail/Outlook', manual: 'Pelo painel' };
  const form = h(
    'form',
    {
      class: 'inline-form',
      id: 'unsub-form',
      novalidate: true,
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          await request('/api/unsubscribes', { method: 'POST', body: { email: new FormData(form).get('email') } });
          toast('Descadastrado. Os próximos envios pulam este endereço.');
          route();
        } catch (error) {
          if (!showFieldErrors(form, error)) fail(error);
        }
      },
    },
    h('label', { class: 'field' }, h('span', {}, 'Descadastrar a pedido (por telefone, resposta do e-mail…)'), h('div', { class: 'row' }, h('input', { name: 'email', type: 'email', id: 'unsub-email', placeholder: 'email@cliente.com.br' }), h('button', { class: 'btn' }, 'Descadastrar')), h('small', { class: 'error', 'data-error': 'email' })),
  );
  fill(
    main,
    h('header', { class: 'page__head' }, h('div', {}, h('h1', {}, 'Descadastros'), h('p', { class: 'muted' }, 'Quem pediu para não receber mais. Estes endereços ficam fora de todos os envios, inclusive dos que já estão na fila.')), unsubscribes.length > 0 && h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => download('/api/unsubscribes.csv', 'descadastros.csv').catch(fail) }, 'Exportar (.csv)')),
    form,
    unsubscribes.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            { class: 'log', id: 'unsubs' },
            h('thead', {}, h('tr', {}, h('th', {}, 'E-mail'), h('th', {}, 'Quando'), h('th', {}, 'Como'), h('th', {}, ''))),
            h(
              'tbody',
              {},
              unsubscribes.map((u) =>
                h(
                  'tr',
                  {},
                  h('td', {}, u.email),
                  h('td', { class: 'small' }, fullTime(u.at)),
                  h('td', { class: 'small' }, how[u.source] ?? u.source),
                  h(
                    'td',
                    {},
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn btn--link btn--small',
                        title: 'Só se a pessoa pediu para voltar a receber',
                        onclick: async () => {
                          try {
                            await request(`/api/unsubscribes/${encodeURIComponent(u.email)}`, { method: 'DELETE' });
                            toast(`${u.email} voltou a receber.`);
                            route();
                          } catch (error) {
                            fail(error);
                          }
                        },
                      },
                      'Voltou a querer receber',
                    ),
                  ),
                ),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted empty-row' }, 'Ninguém se descadastrou.'),
  );
}

// ───────────────────────── configuração ─────────────────────────
async function showConfig(main) {
  config = await get('/api/config');
  const s = config.smtp;
  const row = (label, value) => h('div', {}, h('dt', {}, label), h('dd', {}, value ?? h('span', { class: 'muted' }, '—')));
  fill(
    main,
    h('header', { class: 'page__head' }, h('div', {}, h('h1', {}, 'Configuração'), h('p', { class: 'muted' }, 'A configuração fica no arquivo .env do servidor. A senha do SMTP nunca aparece aqui.'))),
    h(
      'section',
      { class: 'card' },
      h('h2', {}, 'Servidor de envio (SMTP) ', s.configured ? h('span', { class: 'badge badge--ok' }, 'Configurado') : h('span', { class: 'badge badge--off' }, 'Falta configurar')),
      !s.configured && h('ul', { class: 'problems' }, s.problems.map((p) => h('li', {}, p))),
      h('dl', { class: 'facts' }, row('Servidor', s.host ? `${s.host}:${s.port}${s.secure ? ' (TLS)' : ' (STARTTLS)'}` : null), row('Usuário', s.user), row('Remetente', s.from || null), row('Respostas para', s.replyTo)),
      s.configured && h('button', { type: 'button', class: 'btn', id: 'verify', onclick: verify }, 'Testar conexão'),
      h('p', { id: 'verify-result', 'aria-live': 'polite' }),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', {}, 'Descadastro ', config.unsubscribe ? h('span', { class: 'badge badge--ok' }, 'Ativo') : h('span', { class: 'badge badge--wait' }, 'Sem link')),
      h('p', {}, config.unsubscribe ? ['Cada e-mail sai com o link ', h('code', {}, `${config.publicUrl}/descadastrar?…`), ' e o cabeçalho List-Unsubscribe (o botão "Cancelar inscrição" do Gmail e do Outlook).'] : 'Defina PUBLIC_URL no .env com o endereço público deste servidor para os e-mails saírem com o link de descadastro. Para envios a clientes, isso é obrigatório pela LGPD e pelas regras do Gmail para quem envia muito.'),
    ),
    h('section', { class: 'card' }, h('h2', {}, 'Anexos'), h('p', {}, 'A coluna de anexo da planilha traz só o nome do arquivo. Ele é procurado na pasta ', h('code', {}, config.attachmentsDir), ' (ANEXOS_DIR). Nada fora dela pode ser anexado, e cada anexo tem no máximo 10 MB.')),
  );
}

async function verify() {
  const btn = $('#verify');
  btn.disabled = true;
  const out = $('#verify-result');
  out.className = 'note';
  out.textContent = 'Conectando…';
  try {
    const { data } = await request('/api/config/verify', { method: 'POST' });
    out.className = `note ${data.ok ? 'note--ok' : 'note--bad'}`;
    out.textContent = data.message;
  } catch (error) {
    out.className = 'note note--bad';
    out.textContent = error.message;
  } finally {
    btn.disabled = false;
  }
}

// ───────────────────────── rotas ─────────────────────────
async function route() {
  clearTimeout(refreshTimer);
  const main = $('#main');
  const hash = location.hash || '#/';
  const page = hash.startsWith('#/novo') ? 'novo' : hash.startsWith('#/descadastros') ? 'descadastros' : hash.startsWith('#/config') ? 'config' : 'envios';
  for (const a of $$('.nav a')) a.setAttribute('aria-current', a.dataset.page === page ? 'page' : 'false');
  document.body.dataset.state = 'loading';
  try {
    if (!config) config = await get('/api/config');
    const pill = $('#smtp-pill');
    pill.hidden = false;
    pill.className = `smtp-pill ${config.smtp.configured ? 'smtp-pill--ok' : 'smtp-pill--off'}`;
    pill.textContent = config.smtp.configured ? `SMTP: ${config.smtp.host}` : 'SMTP não configurado';
    const m = /^#\/envio\/(\d+)/.exec(hash);
    if (m) await showCampaign(main, m[1]);
    else if (page === 'novo') await showNew(main);
    else if (page === 'descadastros') await showUnsubscribes(main);
    else if (page === 'config') await showConfig(main);
    else await showList(main);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) fill(main, h('div', { class: 'empty' }, h('h2', {}, 'Não encontrado'), h('p', {}, error.message), h('a', { class: 'btn', href: '#/' }, 'Ver os envios')));
    else fill(main, h('div', { class: 'empty' }, h('h2', {}, 'Não foi possível carregar'), h('p', {}, error.message), h('button', { type: 'button', class: 'btn', onclick: route }, 'Tentar de novo')));
  }
  // Página nova começa do topo (a atualização automática da mesma página mantém a rolagem).
  if (hash !== lastHash) window.scrollTo?.(0, 0);
  lastHash = hash;
  document.body.dataset.state = 'ready';
}
let lastHash = null;

window.addEventListener('hashchange', () => {
  detailState.filter = '';
  route();
});
route();
