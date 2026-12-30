// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnTestServer } from './helpers/spawn-server.js';

const nodeFetch = globalThis.fetch;
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
let server;
let caixa;

async function waitFor(check, { timeout = 8000, message = 'condição' } = {}) {
  const start = Date.now();
  for (;;) {
    try {
      const value = check();
      if (value) return value;
    } catch {
      // ainda não
    }
    if (Date.now() - start > timeout) throw new Error(`tempo esgotado esperando ${message}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}
function text(s, root) {
  const el = typeof s === 'string' ? $(s, root) : s;
  if (!el) return undefined;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const out = [];
  while (walker.nextNode()) out.push(walker.currentNode.nodeValue);
  return out.join(' ').replace(/\s+/g, ' ').trim();
}
const ready = () => waitFor(() => document.body.dataset.state === 'ready', { message: 'página pronta' });
async function go(hash) {
  document.body.dataset.state = 'navegando';
  location.hash = hash;
  await ready();
}
const type = (sel, value) => {
  const el = $(sel);
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
};
const hideToast = () => ($('#toast').hidden = true);
const toastText = () => waitFor(() => !$('#toast').hidden && $('#toast').textContent, { message: 'aviso' });

beforeAll(async () => {
  server = await spawnTestServer(path.resolve(__dirname, 'helpers/test-server.mjs'));
  caixa = /CAIXA=(\S+)/.exec(server.output)[1];
  const sample = readFileSync(path.resolve(__dirname, '../public/exemplos/clientes.csv'));
  globalThis.fetch = (p, init) => (String(p).includes('exemplos/clientes.csv') ? Promise.resolve(new Response(sample)) : nodeFetch(String(p).startsWith('http') ? p : server.base + p, init));
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close() {
    this.removeAttribute('open');
  };
  document.documentElement.innerHTML = readFileSync(path.resolve(__dirname, '../index.html'), 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');
  await import('../src/main.js');
  await ready();
}, 20_000);
afterAll(() => server?.stop());

describe('painel', () => {
  it('começa vazio e mostra o SMTP em uso', async () => {
    expect(text('.empty h2')).toBe('Mande o primeiro envio');
    expect(text('#smtp-pill')).toBe('SMTP: 127.0.0.1');
  });

  it('novo envio: planilha de exemplo, linhas de fora, campos e erro de campo inexistente', async () => {
    await go('#/novo');
    $('#use-sample').click();
    await waitFor(() => $$('#field-chips .chip').length, { message: 'campos' });
    expect($$('#field-chips .chip').map((c) => c.textContent)).toEqual(['{nome}', '{email}', '{empresa}', '{vencimento}', '{valor}', '{anexo}']);
    expect($('#f-emailColumn').value).toBe('email');
    expect(text('.report__line')).toBe('12 destinatários de 14 linhas');
    expect(text('#skipped summary')).toBe('2 linhas ficam de fora');
    expect($$('#skipped li').map((li) => text(li))).toEqual(['linha 7 fabio.nunes@gmail — Endereço inválido.', 'linha 10 Ana.Souza@example.com — Repetido (já está na linha 2).']);

    type('#f-subject', 'Oi {nmoe}');
    await waitFor(() => text('[data-error="subject"]'), { message: 'erro no assunto' });
    expect(text('[data-error="subject"]')).toBe('Campo que não existe na planilha: {nmoe} (não seria {nome}?).');
    type('#f-subject', '{nome}, seu boleto de dezembro');
    // Inserir campo pelo botão, onde está o cursor.
    type('#f-body', 'Olá, !\n\nValor: R$ ');
    $('#f-body').focus();
    $('#f-body').setSelectionRange(5, 5);
    $('.chip[data-field="nome"]').click();
    $('#f-body').setSelectionRange($('#f-body').value.length, $('#f-body').value.length);
    $('.chip[data-field="valor"]').click();
    expect($('#f-body').value).toBe('Olá, {nome}!\n\nValor: R$ {valor}');
    const attach = $('#f-attachmentColumn');
    attach.value = 'anexo';
    attach.dispatchEvent(new Event('change'));
    await waitFor(() => $('#pv-attachment') && !text('[data-error="subject"]'), { message: 'prévia com anexo' });
    expect(text('#pv-to')).toBe('ana.souza@example.com · linha 2');
    expect(text('#pv-subject')).toBe('Ana Souza, seu boleto de dezembro');
    expect(text('#pv-attachment')).toBe('📎 boleto-ana-souza.pdf (1 KB)');
    expect($('.preview__frame').getAttribute('srcdoc')).toContain('Olá, Ana Souza!');
    expect($('.preview__frame').hasAttribute('sandbox')).toBe(true);
  });

  it('prévia anda entre destinatários (cliques rápidos somam) e avisa campo vazio', async () => {
    type('#f-body', 'Olá, {nome}! Empresa: {empresa}');
    await waitFor(() => $('.preview__frame').getAttribute('srcdoc').includes('Empresa: Padaria'), { message: 'prévia' });
    $('#next-recipient').click();
    $('#next-recipient').click();
    $('#next-recipient').click();
    expect(text('#recipient-pos')).toBe('4 de 12');
    await waitFor(() => text('#pv-to')?.startsWith('diego.rocha'), { message: 'quarto destinatário' });
    expect(text('#pv-missing')).toBe('Vazio para esta pessoa: {empresa}');
    expect(text('#warnings summary')).toBe('1 destinatário com campo vazio');
    type('#f-body', 'Olá, {nome}! Empresa: {empresa|sua empresa}. Valor: R$ {valor}');
    await waitFor(() => !$('#pv-missing') && !$('#warnings'), { message: 'sem aviso' });
  });

  it('envio de teste e criação: o envio sai, falha onde a caixa não existe e tenta de novo na caixa cheia', async () => {
    await nodeFetch(caixa, { method: 'POST' });
    type('#f-to', 'eu@loja.test');
    $('#send-test').click();
    await waitFor(() => text('#test-result'), { message: 'resultado do teste' });
    expect(text('#test-result')).toBe('Teste enviado para eu@loja.test com os dados de diego.rocha@example.com.');
    expect($('#test-result').className).toBe('note note--ok');

    type('#f-rate', '600');
    $('#create').click();
    await waitFor(() => text('[data-error="name"]'), { message: 'erro no nome' });
    expect(text('[data-error="name"]')).toBe('Dê um nome ao envio (só você vê).');
    type('#f-name', 'Boletos de dezembro');
    hideToast();
    $('#create').click();
    await waitFor(() => location.hash.startsWith('#/envio/') && $('#log'), { message: 'detalhe' });
    expect(await toastText()).toBe('Enviando para 12 pessoas.');
    await waitFor(() => text('#campaign-name')?.includes('Concluído'), { timeout: 15_000, message: 'envio concluído' });
    expect($$('.stat').map((s) => text(s))).toEqual(['11 Enviados', '0 Na fila', '0 Tentando de novo', '1 Falharam', '2 Fora da lista']);
    const carla = $$('#log tbody tr').find((tr) => tr.textContent.includes('carla@caixa-cheia.test'));
    expect(text(carla.children[2])).toBe('Enviado (3 tentativas)');
    $('.tab[data-filter="falhou"]').click();
    await waitFor(() => $$('#log tbody tr').length === 1, { message: 'filtro' });
    expect(text('#log tbody tr')).toMatch(/^8 gabriela@inexistente\.test 📎 boleto-gabriela-torres\.pdf Falhou Endereço recusado pelo servidor/);
    expect(text('#retry')).toBe('Reenviar 1 falha');
    const got = await nodeFetch(caixa).then((r) => r.json());
    expect(got.filter((m) => m.subject === 'Ana Souza, seu boleto de dezembro')).toHaveLength(1);
  });

  it('agendar e cancelar com confirmação; a lista mostra os dois', async () => {
    await go('#/novo');
    $('#use-sample').click();
    await waitFor(() => $$('#field-chips .chip').length, { message: 'campos' });
    type('#f-name', 'Recesso');
    type('#f-subject', 'Recesso de fim de ano');
    type('#f-body', 'Olá, {nome}! Estaremos em recesso.');
    $('#when-later').click();
    $('#when-later').dispatchEvent(new Event('change'));
    $('#f-scheduledAt').value = '2027-01-10T09:00';
    $('#f-scheduledAt').dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 400));
    $('#create').click();
    await waitFor(() => location.hash.startsWith('#/envio/') && $('#log'), { message: 'detalhe' });
    expect(text('#campaign-name')).toBe('Recesso Agendado');
    $('#cancel').click();
    await waitFor(() => $('#dialog').hasAttribute('open'));
    expect(text('#dialog p')).toBe('Cancelar "Recesso"? As 12 mensagens que ainda não saíram não serão enviadas.');
    $('#confirm-yes').click();
    await waitFor(() => text('#campaign-name') === 'Recesso Cancelado', { message: 'cancelado' });
    expect(text('.stat')).toBe('0 Enviados');
    await go('#/');
    expect($$('.campaign').map((c) => [text('.campaign__name', c), text('.badge', c)])).toEqual([
      ['Recesso', 'Cancelado'],
      ['Boletos de dezembro', 'Concluído'],
    ]);
  });

  it('descadastros: manual com validação, lista e voltar a receber', async () => {
    await go('#/descadastros');
    type('#unsub-email', 'sem-arroba');
    $('#unsub-form').dispatchEvent(new Event('submit', { cancelable: true }));
    await waitFor(() => text('[data-error="email"]'), { message: 'erro' });
    expect(text('[data-error="email"]')).toBe('Falta o @.');
    type('#unsub-email', 'Cliente@Example.com');
    $('#unsub-form').dispatchEvent(new Event('submit', { cancelable: true }));
    await waitFor(() => $('#unsubs'), { message: 'lista' });
    expect(text('#unsubs tbody tr td')).toBe('cliente@example.com');
    expect(text('#unsubs tbody tr td:nth-child(3)')).toBe('Pelo painel');
    $('#unsubs tbody button').click();
    await waitFor(() => !$('#unsubs'), { message: 'voltou a receber' });
  });

  it('configuração: testa a conexão com o SMTP', async () => {
    await go('#/config');
    expect(text('.card .badge')).toBe('Configurado');
    $('#verify').click();
    await waitFor(() => text('#verify-result')?.startsWith('Conectou'), { message: 'verificação' });
    expect($('#verify-result').className).toBe('note note--ok');
  });
});
