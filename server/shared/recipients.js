/**
 * Lista de destinatários a partir da planilha: acha a coluna de e-mail, confere cada endereço,
 * tira duplicados e descadastrados, confere o anexo de cada um e avisa campos vazios.
 * Função pura: o que vem do disco (anexo existe? tamanho?) chega por parâmetro.
 */
import { fieldKey, placeholders } from './template.js';

// Prático, não a RFC inteira: algo@dominio.tld, sem espaços, com TLD de 2+ letras.
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,}$/i;

export function normalizeEmail(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^mailto:/i, '')
    .replace(/^.*<([^>]+)>$/, '$1')
    .toLowerCase();
}

/** Motivo de um e-mail não servir, ou null se está ok. */
export function emailProblem(email) {
  if (!email) return 'E-mail vazio.';
  if (/\s/.test(email)) return 'E-mail com espaço no meio.';
  if (!email.includes('@')) return 'Falta o @.';
  if (email.includes('..')) return 'Dois pontos seguidos.';
  if (!EMAIL.test(email)) return 'Endereço inválido.';
  const [, domain] = email.split('@');
  const typos = { 'gmail.co': 'gmail.com', 'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'hotmail.co': 'hotmail.com', 'hotmal.com': 'hotmail.com', 'outlook.co': 'outlook.com', 'yahoo.com.b': 'yahoo.com.br', 'gmail.com.br': 'gmail.com' };
  if (typos[domain]) return `Domínio provavelmente errado: ${domain} (não seria ${typos[domain]}?).`;
  return null;
}

/** Coluna de e-mail: pelo nome, ou a que tem mais valores com @. */
export function detectEmailColumn(header, rows) {
  const byName = header.find((h) => /^(e-?mail|email|correio|endere[cç]o de e-?mail)$/.test(fieldKey(h)));
  if (byName) return byName;
  let best = null;
  let bestN = 0;
  header.forEach((h, i) => {
    const n = rows.slice(0, 200).filter((r) => /@/.test(r[i] ?? '')).length;
    if (n > bestN) [best, bestN] = [h, n];
  });
  return best;
}

export function detectAttachmentColumn(header) {
  return header.find((h) => /^(anexo|arquivo|anexos|attachment|boleto|pdf)$/.test(fieldKey(h))) ?? null;
}

/**
 * @param {{ header: string[], rows: string[][], lines: number[] }} table
 * @param {{ emailColumn: string, attachmentColumn?: string|null, templates: string[],
 *   suppressed?: Set<string>, attachmentInfo?: (name: string) => ({ ok: true, size: number } | { ok: false, reason: string }) }} o
 */
export function buildRecipients(table, { emailColumn, attachmentColumn = null, templates = [], suppressed = new Set(), attachmentInfo }) {
  const idx = table.header.findIndex((h) => fieldKey(h) === fieldKey(emailColumn));
  if (idx === -1) throw new Error(`A coluna "${emailColumn}" não existe na planilha.`);
  const aIdx = attachmentColumn ? table.header.findIndex((h) => fieldKey(h) === fieldKey(attachmentColumn)) : -1;
  if (attachmentColumn && aIdx === -1) throw new Error(`A coluna de anexo "${attachmentColumn}" não existe na planilha.`);
  const used = [...new Set(templates.flatMap((t) => placeholders(t).filter((p) => p.fallback === undefined).map((p) => fieldKey(p.name))))];

  const ok = [];
  const skipped = [];
  const warnings = [];
  const seen = new Map();
  table.rows.forEach((row, i) => {
    const line = table.lines[i];
    const email = normalizeEmail(row[idx]);
    const data = Object.fromEntries(table.header.map((h, c) => [h, row[c] ?? '']));
    const skip = (reason) => skipped.push({ line, email: row[idx] ?? '', reason });
    const problem = emailProblem(email);
    if (problem) return skip(problem);
    if (seen.has(email)) return skip(`Repetido (já está na linha ${seen.get(email)}).`);
    seen.set(email, line);
    if (suppressed.has(email)) return skip('Descadastrado: pediu para não receber mais.');
    let attachment = null;
    if (aIdx !== -1) {
      const name = (row[aIdx] ?? '').trim();
      if (name) {
        const info = attachmentInfo ? attachmentInfo(name) : { ok: true, size: 0 };
        if (!info.ok) return skip(`Anexo "${name}": ${info.reason}`);
        attachment = { name, size: info.size };
      }
    }
    const empty = used.filter((k) => !String(data[table.header.find((h) => fieldKey(h) === k)] ?? '').trim());
    if (empty.length) warnings.push({ line, email, fields: empty.map((k) => table.header.find((h) => fieldKey(h) === k) ?? k) });
    ok.push({ line, email, data, attachment });
  });
  return { ok, skipped, warnings };
}
