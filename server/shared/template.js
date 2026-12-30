/**
 * Modelo da mensagem com campos da planilha: "Olá, {nome}!" — e "{empresa|sua empresa}" usa o
 * texto depois da barra quando a célula está vazia. "{{" e "}}" escrevem chaves de verdade.
 * Os nomes dos campos ignoram maiúsculas, acentos e espaços nas pontas ({Nome} = {nome}).
 *
 * Funções puras: o painel usa as mesmas para a prévia.
 */

export const fieldKey = (s) => String(s).trim().toLocaleLowerCase('pt-BR').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ');

const TOKEN = /\{\{|\}\}|\{([^{}|]{1,60})(?:\|([^{}]{0,200}))?\}/g;

/** Campos usados no modelo: [{ name, fallback }]. */
export function placeholders(template) {
  const out = [];
  for (const m of String(template).matchAll(TOKEN)) {
    if (m[1] === undefined) continue;
    const name = m[1].trim();
    if (!out.some((p) => fieldKey(p.name) === fieldKey(name))) out.push({ name, fallback: m[2] });
  }
  return out;
}

/**
 * Confere os campos contra as colunas da planilha. Devolve a lista de campos que não existem,
 * cada um com a coluna mais parecida (para a mensagem "você quis dizer…?").
 */
export function unknownFields(templates, columns) {
  const keys = new Map(columns.map((c) => [fieldKey(c), c]));
  const unknown = [];
  for (const t of templates) {
    for (const p of placeholders(t)) {
      if (keys.has(fieldKey(p.name)) || unknown.some((u) => fieldKey(u.name) === fieldKey(p.name))) continue;
      unknown.push({ name: p.name, suggestion: closest(fieldKey(p.name), [...keys.keys()].map((k) => keys.get(k))) });
    }
  }
  return unknown;
}

function closest(name, columns) {
  let best = null;
  let bestD = Infinity;
  for (const c of columns) {
    const d = distance(name, fieldKey(c));
    if (d < bestD) [best, bestD] = [c, d];
  }
  return bestD <= Math.max(2, Math.floor(name.length / 3)) ? best : null;
}

function distance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

/**
 * Preenche o modelo com uma linha ({ coluna: valor }). Devolve { text, missing } — missing são
 * os campos que ficaram vazios sem texto alternativo (o painel avisa antes de enviar).
 */
export function render(template, row) {
  const values = new Map(Object.entries(row).map(([k, v]) => [fieldKey(k), v == null ? '' : String(v).trim()]));
  const missing = [];
  const text = String(template).replace(TOKEN, (all, name, fallback) => {
    if (all === '{{') return '{';
    if (all === '}}') return '}';
    const v = values.get(fieldKey(name)) ?? '';
    if (v) return v;
    if (fallback !== undefined) return fallback;
    if (!missing.includes(name.trim())) missing.push(name.trim());
    return '';
  });
  return { text, missing };
}

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Texto → HTML simples e seguro: parágrafos, quebras de linha, **negrito** e links
 * automáticos. Tudo que veio da planilha é escapado (um nome com "<script>" vira texto).
 */
export function textToHtml(text) {
  const inline = (s) =>
    escapeHtml(s)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)]/g, (url) => `<a href="${url}">${url}</a>`);
  return String(text)
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p style="margin:0 0 14px">${p.split('\n').map(inline).join('<br>')}</p>`)
    .join('\n');
}

/** Mensagem completa (texto e HTML), com o rodapé de descadastro quando houver link. */
export function buildMessage({ subject, body }, row, { unsubscribeUrl } = {}) {
  const s = render(subject, row);
  const b = render(body, row);
  const subjectText = s.text.replace(/\s+/g, ' ').trim();
  const clean = b.text.replace(/\r\n?/g, '\n').trim();
  let html = textToHtml(clean);
  let text = clean.replace(/\*\*(.+?)\*\*/g, '$1'); // no texto puro, o negrito vira só o texto
  if (unsubscribeUrl) {
    text += `\n\n--\nNão quer mais receber estes e-mails? Descadastre-se: ${unsubscribeUrl}`;
    html += `\n<p style="margin:24px 0 0;font-size:12px;color:#777">Não quer mais receber estes e-mails? <a href="${escapeHtml(unsubscribeUrl)}" style="color:#777">Descadastre-se</a>.</p>`;
  }
  html = `<!doctype html><html lang="pt-BR"><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#222">\n${html}\n</body></html>`;
  return { subject: subjectText, text: `${text}\n`, html, missing: [...new Set([...s.missing, ...b.missing])] };
}
