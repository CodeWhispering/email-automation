/**
 * Gera os "boletos" de exemplo em exemplos/anexos: PDFs pequenos de verdade, de uma página,
 * com o nome e o valor de cada cliente FICTÍCIO da planilha public/exemplos/clientes.csv.
 * Usados pela demonstração (npm run demo) e pelos testes.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('..', import.meta.url);
const dir = fileURLToPath(new URL('exemplos/anexos/', root));

/** PDF mínimo (texto em Helvetica, WinAnsi). */
export function tinyPdf(lines) {
  const esc = (s) => s.replace(/[\\()]/g, '\\$&');
  const content = `BT /F1 14 Tf 60 760 Td 18 TL ${lines.map((l) => `(${esc(l)}) '`).join(' ')} ET`;
  const latin = Buffer.from(content, 'latin1');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets = [];
  let size = parts[0].length;
  objs.forEach((o, i) => {
    const body = o === null ? Buffer.concat([Buffer.from(`<< /Length ${latin.length} >>\nstream\n`), latin, Buffer.from('\nendstream')]) : Buffer.from(o, 'latin1');
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);
    offsets.push(size);
    size += chunk.length;
    parts.push(chunk);
  });
  const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`;
  parts.push(Buffer.from(xref));
  return Buffer.concat(parts);
}

const csv = await readFile(new URL('public/exemplos/clientes.csv', root), 'utf8');
await mkdir(dir, { recursive: true });
let n = 0;
for (const line of csv.trim().split('\n').slice(1)) {
  const [nome, , empresa, venc, valor, anexo] = line.split(';');
  if (!anexo) continue;
  await writeFile(`${dir}${anexo}`, tinyPdf(['EXEMPLO FICTICIO - NAO PAGUE', '', `Cliente: ${nome}`, `Empresa: ${empresa || '-'}`, `Vencimento: ${venc}`, `Valor: R$ ${valor}`]));
  n++;
}
console.log(`${n} anexos em exemplos/anexos`);
