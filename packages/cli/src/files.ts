import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { CliError } from './chain.js';

/**
 * Turn file arguments into a list of files and folders.
 *
 * Wildcards (`*`, `?`) in the file-name part are expanded here, in that one
 * directory, because not every shell does it (PowerShell passes `*.pdf`
 * through unchanged). Wildcards pick files only; a folder is signed when it is
 * named itself (see folder.ts). Duplicates are removed, keeping the first
 * occurrence, so the batch order is the order given.
 */
export function expandFileArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    const key = pathKey(p);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(p);
    }
  };
  for (const arg of args) {
    if (!existsSync(arg) && /[*?]/.test(dirname(arg))) {
      throw new CliError(`wildcards are only supported in the file name: ${arg}`);
    }
    if (existsSync(arg) || !/[*?]/.test(basename(arg))) {
      if (!existsSync(arg)) throw new CliError(`no such file: ${arg}`);
      const st = statSync(arg);
      if (!st.isFile() && !st.isDirectory()) throw new CliError(`${arg} is not a file or a folder`);
      add(arg);
      continue;
    }
    const dir = dirname(arg);
    if (/[*?]/.test(dir)) throw new CliError(`wildcards are only supported in the file name: ${arg}`);
    const re = globToRegExp(basename(arg));
    const matches = (existsSync(dir) ? readdirSync(dir) : [])
      .filter((name) => re.test(name))
      .filter((name) => !isSteleArtifact(name))
      .map((name) => (dir === '.' ? name : join(dir, name)))
      .filter((p) => statSync(p).isFile())
      .sort((a, b) => a.localeCompare(b));
    if (matches.length === 0) throw new CliError(`no files match ${arg}`);
    matches.forEach(add);
  }
  return out;
}

/**
 * Identity of a path for duplicate detection: case-insensitive only where the
 * usual file systems are (Windows, macOS). On Linux "A.txt" and "a.txt" are
 * two different files and must both be signed.
 */
export function pathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  const abs = resolve(p);
  return platform === 'win32' || platform === 'darwin' ? abs.toLowerCase() : abs;
}

/** Receipts, certificates, drafts, manifests, logs and reports are never part of a batch picked by wildcard. */
export function isSteleArtifact(name: string): boolean {
  return (
    /\.(stele\.(json|pdf|json\.pending)|stele-(manifest|log)\.json(\.pending)?|stele-report\.pdf)$/i.test(name) ||
    /\.stele\.[A-Z2-7]{8}\.(json|pdf|json\.pending)$/.test(name)
  );
}

/** What a proof consists of: losing one of these can lose a signature for good. PDFs can be made again. */
export function isSteleProof(name: string): boolean {
  return isSteleArtifact(name) && !/\.pdf$/i.test(name);
}

function globToRegExp(glob: string): RegExp {
  const body = [...glob].map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('');
  // Case-insensitive on Windows and macOS (their usual file systems), exact elsewhere.
  return new RegExp(`^${body}$`, process.platform === 'linux' ? '' : 'i');
}

/** SHA-512 of a file, read as a stream so file size does not matter. */
export async function hashFile(path: string): Promise<{ sha512: Uint8Array; size: number }> {
  const h = createHash('sha512');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    h.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { sha512: new Uint8Array(h.digest()), size };
}
