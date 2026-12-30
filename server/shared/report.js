/** CSV no jeito do Excel brasileiro: ";" entre colunas, BOM para os acentos e CRLF. */
export const BOM = '﻿';

export function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  // Texto que começa com =, +, @ (ou - sem ser número) viraria fórmula no Excel.
  const safe = /^[=+@\t\r]/.test(s) || (/^-/.test(s) && !/^-[\d.,]+$/.test(s)) ? `'${s}` : s;
  return /[;"\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export const toCsv = (rows) => BOM + rows.map((r) => r.map(csvCell).join(';')).join('\r\n') + '\r\n';
