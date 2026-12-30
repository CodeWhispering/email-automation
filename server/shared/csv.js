/**
 * (Mesma leitura do #43 csv-report-generator e do #44 csv-analyzer.)
 *
 * Leitura de CSV do jeito que eles chegam de verdade: exportados do Excel em português
 * (separador ";", vírgula decimal, codificação Windows-1252), de sistemas (",", ponto decimal,
 * UTF-8 com BOM) ou de bancos (tabulação). Funciona igual no navegador e no Node.
 */

export class CsvError extends Error {}

export const MAX_ROWS = 500_000;

/** Bytes → texto. Tenta UTF-8; se não for UTF-8 válido, usa Windows-1252 (o "ANSI" do Excel no Brasil). */
export function decode(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text;
  let encoding = 'UTF-8';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(u8);
  } catch {
    text = new TextDecoder('windows-1252').decode(u8);
    encoding = 'Windows-1252';
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return { text, encoding };
}

/** Separa os campos de uma linha respeitando aspas (para contar separadores). */
function countOutsideQuotes(line, ch) {
  let n = 0;
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    else if (c === ch && !quoted) n += 1;
  }
  return n;
}

/** Descobre o separador olhando as primeiras linhas: o que aparece o mesmo número de vezes (e mais vezes) em todas. */
export function detectDelimiter(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 30);
  if (!lines.length) return ',';
  let best = ',';
  let bestScore = -1;
  for (const d of [';', ',', '\t', '|']) {
    const counts = lines.map((l) => countOutsideQuotes(l, d));
    if (!counts[0]) continue;
    const same = counts.filter((c) => c === counts[0]).length / counts.length;
    const score = same * 100 + Math.min(counts[0], 50);
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

/**
 * CSV (RFC 4180): aspas, aspas dobradas, quebra de linha dentro de aspas, CRLF ou LF.
 * Devolve { header, rows, delimiter, warnings }. Linhas com campos a mais ou a menos são
 * ajustadas e avisadas (com o número da linha no arquivo).
 */
export function parseCsv(text, { delimiter = detectDelimiter(text), maxRows = MAX_ROWS } = {}) {
  const records = [];
  const lineOf = [];
  let field = '';
  let row = [];
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  const endField = () => {
    row.push(field);
    field = '';
  };
  const endRow = () => {
    endField();
    if (!(row.length === 1 && row[0].trim() === '')) {
      records.push(row);
      lineOf.push(rowLine);
      if (records.length > maxRows + 1) throw new CsvError(`O arquivo tem mais de ${maxRows.toLocaleString('pt-BR')} linhas.`);
    }
    row = [];
  };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else {
        if (c === '\n') line += 1;
        field += c;
      }
      continue;
    }
    if (c === '"' && field.trim() === '') {
      field = '';
      quoted = true;
    } else if (c === delimiter) endField();
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i += 1;
      endRow();
      line += 1;
      rowLine = line;
    } else field += c;
  }
  if (quoted) throw new CsvError('Aspas abertas e não fechadas: o arquivo parece cortado ou com aspas a mais.');
  if (field !== '' || row.length) endRow();
  if (!records.length) throw new CsvError('O arquivo está vazio.');

  const header = uniqueNames(records[0]);
  const warnings = [];
  const mismatches = [];
  const rows = records.slice(1).map((r, i) => {
    if (r.length !== header.length) {
      mismatches.push({ line: lineOf[i + 1], fields: r.length });
      if (warnings.length < 20) warnings.push(`Linha ${lineOf[i + 1]}: ${r.length} campo(s), o cabeçalho tem ${header.length}.`);
      else if (warnings.length === 20) warnings.push('…e outras linhas com o número de campos diferente.');
      return r.length > header.length ? r.slice(0, header.length) : [...r, ...Array(header.length - r.length).fill('')];
    }
    return r;
  });
  // lines: a linha do arquivo onde cada registro começa (para apontar problemas)
  return { header, rows, delimiter, warnings, mismatches, lines: lineOf.slice(1) };
}

/** Nomes de coluna únicos e não vazios ("Coluna 3", "valor (2)"). */
function uniqueNames(raw) {
  const seen = new Map();
  return raw.map((n, i) => {
    let name = n.trim() || `Coluna ${i + 1}`;
    const key = name.toLowerCase();
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (count > 1) name = `${name} (${count})`;
    return name;
  });
}

// ------------------------------------------------------------------ números e datas
const BR = /^-?(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+)?$/;
const US = /^-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;

/** Limpa "R$ 1.234,56", "12%", "(1.234,00)" (negativo de contador). */
function cleanNumber(s) {
  let t = String(s).trim().replace(/ /g, ' ');
  if (!t) return null;
  let negative = false;
  if (/^\(.*\)$/.test(t)) {
    negative = true;
    t = t.slice(1, -1);
  }
  if (t.startsWith('-')) {
    negative = !negative;
    t = t.slice(1).trim();
  }
  t = t.replace(/^(R\$|US\$|\$|€)\s*/i, '').replace(/\s*%$/, '').replace(/\s+/g, '');
  if (t.startsWith('-')) {
    negative = !negative;
    t = t.slice(1);
  }
  return { t, negative };
}

/** "1.234,56" no estilo 'br' ou "1,234.56" no estilo 'us'. Devolve null se não for número. */
export function parseNumber(s, style = 'br') {
  const c = cleanNumber(s);
  if (!c || !c.t) return null;
  let n;
  if (style === 'br') {
    if (!BR.test(c.t)) return null;
    n = Number(c.t.replace(/\./g, '').replace(',', '.'));
  } else {
    if (!US.test(c.t)) return null;
    n = Number(c.t.replace(/,/g, ''));
  }
  if (!Number.isFinite(n)) return null;
  return c.negative ? -n : n;
}

/**
 * Qual estilo de número uma coluna usa. "1.234" é ambíguo (mil no Brasil, um vírgula dois
 * três nos EUA): decide pelos valores que não são ambíguos e, empatando, pelo separador do arquivo.
 */
export function detectNumberStyle(values, delimiter = ';') {
  let br = 0;
  let us = 0;
  for (const v of values) {
    const c = cleanNumber(v);
    if (!c?.t) continue;
    const okBr = BR.test(c.t);
    const okUs = US.test(c.t);
    if (okBr && !okUs) br += 1;
    else if (okUs && !okBr) us += 1;
  }
  if (br !== us) return br > us ? 'br' : 'us';
  return delimiter === ',' ? 'us' : 'br';
}

/** "31/12/2026", "2026-12-31", "31-12-2026", "31/12/26", com ou sem hora → "2026-12-31"; senão null. */
export function parseDate(s) {
  const t = String(s ?? '').trim();
  let y;
  let m;
  let d;
  let r = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(t);
  if (r) [, y, m, d] = r;
  else {
    r = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})(?: [\d:]+)?$/.exec(t);
    if (!r) return null;
    [, d, m, y] = r;
    if (y.length === 2) y = `20${y}`;
  }
  const yy = Number(y);
  const mm = Number(m);
  const dd = Number(d);
  if (mm < 1 || mm > 12 || dd < 1 || dd > new Date(yy, mm, 0).getDate()) return null;
  return `${String(yy).padStart(4, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

// ------------------------------------------------------------------ tipos das colunas
/**
 * Tipo de cada coluna pelos valores: número (com o estilo), data ou texto. Uma coluna é
 * número/data se pelo menos 95% dos valores preenchidos forem (o resto vira vazio e é contado).
 * Códigos com zero à esquerda ("00123", CEP, CPF) continuam texto.
 */
export function inferColumns(header, rows, delimiter = ';') {
  return header.map((name, index) => {
    const values = rows.map((r) => r[index] ?? '');
    const filled = values.filter((v) => v.trim() !== '');
    const column = { name, index, type: 'text', empty: values.length - filled.length, invalid: 0 };
    if (!filled.length) return column;
    const leadingZero = filled.filter((v) => /^0\d/.test(v.trim())).length;
    // conta o formato de data, mesmo que a data não exista (31/02): ela vira um erro da coluna de datas
    const dates = filled.filter((v) => parseDate(v) || /^\d{1,2}[/.-]\d{1,2}[/.-](\d{2}|\d{4})$|^\d{4}-\d{1,2}-\d{1,2}$/.test(v.trim())).length;
    if (dates / filled.length >= 0.95) return { ...column, type: 'date', invalid: filled.length - dates };
    if (leadingZero / filled.length < 0.2) {
      const style = detectNumberStyle(filled, delimiter);
      const nums = filled.filter((v) => parseNumber(v, style) !== null).length;
      if (nums / filled.length >= 0.95) {
        // "R$" nos valores, ou nome de coluna de dinheiro com centavos ("Valor", "Total", "Preço"…)
        const cents = filled.some((v) => /[.,]\d{2}\s*$/.test(v));
        const money = filled.some((v) => /^\s*\(?-?\s*R\$/i.test(v)) || (cents && /valor|total|pre[çc]o|receita|faturamento|custo|despesa|sal[áa]rio|pagamento|limite|saldo|montante|r\$/i.test(name));
        const percent = filled.some((v) => /%\s*$/.test(v));
        const integer = filled.every((v) => Number.isInteger(parseNumber(v, style)));
        return { ...column, type: 'number', numberStyle: style, format: money ? 'moeda' : percent ? 'percentual' : integer ? 'inteiro' : 'numero', invalid: filled.length - nums };
      }
    }
    return column;
  });
}

/** Texto do CSV → { columns, records } com os valores já convertidos (número, "AAAA-MM-DD" ou texto; vazio = null). */
export function readTable(text, options = {}) {
  const { header, rows, delimiter, warnings } = parseCsv(text, options);
  const columns = inferColumns(header, rows, delimiter);
  const records = rows.map((r) => {
    const o = {};
    for (const c of columns) {
      const raw = (r[c.index] ?? '').trim();
      if (raw === '') o[c.name] = null;
      else if (c.type === 'number') {
        const n = parseNumber(raw, c.numberStyle);
        o[c.name] = c.format === 'percentual' && n !== null ? n / 100 : n;
      } else if (c.type === 'date') o[c.name] = parseDate(raw);
      else o[c.name] = raw;
    }
    return o;
  });
  return { columns, records, delimiter, warnings };
}
