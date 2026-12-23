import { fromHex, toHex, utf8 } from './bytes.js';
import { HASH_LENGTH } from './hash.js';

/**
 * Folder manifest (README: Protocol > Folder manifest): a JSON list of every
 * file in a folder with its size and SHA-512. The manifest is an ordinary file
 * as far as the protocol is concerned: it is what gets signed, so signing a
 * folder needs nothing new on-chain.
 *
 * This module is pure (no I/O): callers list the folder and hash its files.
 * Paths read from a manifest are only ever compared, never opened.
 */

export const MANIFEST_VERSION = 1;
export const MANIFEST_SUFFIX = '.stele-manifest.json';

export interface ManifestEntry {
  /** Relative path, "/"-separated, Unicode NFC. */
  path: string;
  size: number;
  sha512: Uint8Array;
}

export interface Manifest {
  v: number;
  /** Folder name when it was signed. Informational only. */
  folder: string;
  /** Patterns that were left out, so a verifier can leave out the same and say so. */
  exclude: string[];
  files: ManifestEntry[];
}

export class ManifestError extends Error {}

/** Path as stored in a manifest: NFC, so the same name matches across file systems. */
export function manifestPath(segments: readonly string[]): string {
  return segments.join('/').normalize('NFC');
}

/** Same folder contents and excludes in, same bytes out. */
export function serializeManifest(m: Omit<Manifest, 'v'>): string {
  const files = m.files
    .map((f) => ({ f, key: utf8(f.path) }))
    .sort((a, b) => compareBytes(a.key, b.key))
    .map(({ f }) => ({ path: f.path, size: f.size, sha512: toHex(f.sha512) }));
  const exclude = [...new Set(m.exclude)].sort((a, b) => compareBytes(utf8(a), utf8(b)));
  // One file per line: compact for big folders, and still readable and diffable.
  const text =
    `{\n  "stele-manifest": ${MANIFEST_VERSION},\n` +
    `  "folder": ${JSON.stringify(m.folder)},\n` +
    `  "alg": "sha512",\n` +
    `  "exclude": ${JSON.stringify(exclude)},\n` +
    `  "files": [\n${files.map((f) => '    ' + JSON.stringify(f)).join(',\n')}\n  ]\n}\n`;
  parseManifest(text); // never sign something a verifier would refuse
  return text;
}

export function parseManifest(text: string): Manifest {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch (e) {
    throw new ManifestError(`manifest is not valid JSON: ${(e as Error).message}`);
  }
  if (!isObj(o) || !('stele-manifest' in o)) throw new ManifestError('not a Stele folder manifest');
  if (o['stele-manifest'] !== MANIFEST_VERSION) {
    throw new ManifestError(`unsupported manifest version ${JSON.stringify(o['stele-manifest'])}`);
  }
  if (o.alg !== 'sha512') throw new ManifestError(`unsupported fingerprint alg ${JSON.stringify(o.alg)}`);
  if (typeof o.folder !== 'string') throw new ManifestError('folder must be a string');
  if (!Array.isArray(o.exclude)) throw new ManifestError('exclude must be an array');
  const exclude = o.exclude.map((p: unknown) => {
    if (typeof p !== 'string') throw new ManifestError('exclude patterns must be strings');
    if (normalizeExclude(p) !== p) throw new ManifestError(`exclude pattern ${JSON.stringify(p)} is not in canonical form`);
    return p;
  });
  if (!Array.isArray(o.files) || o.files.length === 0) throw new ManifestError('files must be a non-empty array');
  let previous: Uint8Array | undefined;
  const files = o.files.map((f: unknown, i: number): ManifestEntry => {
    const at = `files[${i}]`;
    if (!isObj(f)) throw new ManifestError(`${at} must be an object`);
    const { path, size, sha512 } = f;
    if (typeof path !== 'string' || !isCleanPath(path)) {
      throw new ManifestError(`${at}.path must be a relative path with "/" separators, in Unicode NFC`);
    }
    // Strictly ascending order also rules out duplicates.
    const key = utf8(path);
    if (previous && compareBytes(previous, key) >= 0) throw new ManifestError(`${at}.path is duplicated or out of order`);
    previous = key;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      throw new ManifestError(`${at}.size must be a non-negative integer`);
    }
    if (typeof sha512 !== 'string' || !/^[0-9a-f]+$/.test(sha512) || sha512.length !== HASH_LENGTH * 2) {
      throw new ManifestError(`${at}.sha512 must be ${HASH_LENGTH} bytes of lowercase hex`);
    }
    return { path, size, sha512: fromHex(sha512) };
  });
  return { v: MANIFEST_VERSION, folder: o.folder, exclude, files };
}

export interface FolderDiff {
  /** Listed and identical. */
  unchanged: number;
  /** Listed, but the content differs (or it is no longer a regular file). */
  changed: string[];
  /** Listed, but not in the folder. */
  missing: string[];
  /** In the folder, but not listed. */
  added: string[];
}

/**
 * Compare a folder with its manifest. `irregular` are links, devices and the
 * like: they cannot be checked, so they always count as a difference.
 */
export function compareWithManifest(m: Manifest, files: readonly ManifestEntry[], irregular: readonly string[] = []): FolderDiff {
  const signed = new Map(m.files.map((f) => [f.path, f]));
  const diff: FolderDiff = { unchanged: 0, changed: [], missing: [], added: [] };
  for (const f of files) {
    const s = signed.get(f.path);
    if (!s) diff.added.push(f.path);
    else if (s.size === f.size && toHex(s.sha512) === toHex(f.sha512)) diff.unchanged++;
    else diff.changed.push(f.path);
    signed.delete(f.path);
  }
  for (const p of irregular) {
    if (signed.delete(p)) diff.changed.push(p);
    else diff.added.push(p);
  }
  diff.missing = [...signed.keys()];
  return diff;
}

export function folderMatches(d: FolderDiff): boolean {
  return d.changed.length === 0 && d.missing.length === 0 && d.added.length === 0;
}

/** Canonical form of an exclude pattern. Throws if it could never match, or is ambiguous. */
export function normalizeExclude(pattern: string): string {
  const p = pattern.normalize('NFC').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!isCleanPath(p)) throw new ManifestError(`invalid exclude pattern ${JSON.stringify(pattern)}: use a name or a path inside the folder`);
  return p;
}

/**
 * Exclude rules. A pattern without "/" matches a file or folder NAME at any
 * depth; one with "/" matches a path from the top of the folder. `*` and `?`
 * never cross a "/". An excluded folder leaves out everything in it.
 * Matching is case-sensitive on every system.
 */
export function excludeMatcher(patterns: readonly string[]): (path: string) => boolean {
  const rules = patterns.map((p) => ({ byPath: p.includes('/'), pattern: [...p] }));
  return (path) => {
    const full = [...path];
    const name = [...path.slice(path.lastIndexOf('/') + 1)];
    return rules.some((r) => globMatch(r.pattern, r.byPath ? full : name));
  };
}

/**
 * Glob match without regular expressions: patterns come from manifests, i.e.
 * from strangers, and a hostile one must not be able to hang the verifier.
 */
function globMatch(p: readonly string[], t: readonly string[]): boolean {
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (j < t.length) {
    if (i < p.length && p[i] === '*') {
      star = i++;
      mark = j;
    } else if (i < p.length && (p[i] === '?' ? t[j] !== '/' : p[i] === t[j])) {
      i++;
      j++;
    } else if (star >= 0 && t[mark] !== '/') {
      i = star + 1;
      j = ++mark;
    } else {
      return false;
    }
  }
  while (p[i] === '*') i++;
  return i === p.length;
}

function isCleanPath(p: string): boolean {
  return p.normalize('NFC') === p && !p.includes('\0') && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
