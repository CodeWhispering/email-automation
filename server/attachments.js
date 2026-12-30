/**
 * Anexos por destinatário: a coluna da planilha traz o nome do arquivo (ex.: "boleto-0042.pdf")
 * e ele é procurado na pasta de anexos (ANEXOS_DIR). Nada fora dessa pasta pode ser anexado,
 * nem com "../" no nome.
 */
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep } from 'node:path';

export const MAX_ATTACHMENT = 10 * 1024 * 1024;

/** `label` é como a pasta aparece no painel (o caminho relativo do .env, sem expor o disco todo). */
export function createAttachments(dir, label = dir) {
  const root = resolve(dir);
  const locate = (name) => {
    const file = resolve(root, String(name).replace(/\\/g, '/'));
    const rel = relative(root, file);
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) return null;
    return file;
  };
  return {
    dir: root,
    label,
    /** { ok, size } ou { ok: false, reason } */
    info(name) {
      const file = locate(name);
      if (!file) return { ok: false, reason: 'precisa estar dentro da pasta de anexos.' };
      let st;
      try {
        st = statSync(file);
      } catch {
        return { ok: false, reason: 'arquivo não encontrado na pasta de anexos.' };
      }
      if (!st.isFile()) return { ok: false, reason: 'não é um arquivo.' };
      if (st.size > MAX_ATTACHMENT) return { ok: false, reason: `maior que ${MAX_ATTACHMENT / 1024 / 1024} MB (provedores costumam recusar).` };
      return { ok: true, size: st.size };
    },
    async read(name) {
      const file = locate(name);
      if (!file) throw new Error('fora da pasta de anexos');
      return readFile(file);
    },
  };
}
