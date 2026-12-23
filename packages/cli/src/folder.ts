import { readdirSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import {
  MANIFEST_SUFFIX,
  compareWithManifest,
  excludeMatcher,
  manifestPath,
  normalizeExclude,
  serializeManifest,
  type FolderDiff,
  type Manifest,
  type ManifestEntry,
} from '@stele/core';
import { CliError } from './chain.js';
import { hashFile } from './files.js';

/**
 * Left out of every folder signature: things that change on their own or are
 * not part of the content. They are written in the manifest like any other
 * exclusion, so `verify` applies and reports the same ones.
 */
export const DEFAULT_EXCLUDES: readonly string[] = ['.DS_Store', '.git', '.stele', 'Thumbs.db'];

/** Files hashed at the same time. */
const HASH_CONCURRENCY = 8;

/** `<folder>.stele-manifest.json`, next to the folder so that signing does not change its contents. */
export function manifestPathFor(folder: string): string {
  const abs = resolve(folder);
  if (basename(abs) === '') throw new CliError(`cannot sign ${folder}: it is the top of a drive. Choose a folder inside it.`);
  // Keep the path as the user wrote it when it ends in the folder's name ("." and ".." do not).
  const trimmed = folder.replace(/[\\/]+$/, '');
  return (basename(trimmed) === basename(abs) ? trimmed : abs) + MANIFEST_SUFFIX;
}

export interface FolderListing {
  /** Manifest path -> real path on disk. */
  files: Map<string, string>;
  /** Links, devices, sockets: not followed and never signed. */
  irregular: string[];
  /** Entries left out by an exclude pattern (a folder counts once). */
  excluded: string[];
}

/** Every entry in a folder, recursively. Symbolic links are not followed. */
export function listFolder(folder: string, exclude: readonly string[]): FolderListing {
  const isExcluded = excludeMatcher(exclude);
  const out: FolderListing = { files: new Map(), irregular: [], excluded: [] };
  const seen = new Set<string>();
  // An explicit stack: a very deep folder must not overflow the call stack.
  const pending: string[][] = [[]];
  while (pending.length > 0) {
    const segments = pending.pop()!;
    for (const entry of readdirSync(join(folder, ...segments), { withFileTypes: true })) {
      const here = [...segments, entry.name];
      const path = manifestPath(here);
      if (isExcluded(path)) {
        out.excluded.push(entry.isDirectory() ? path + '/' : path);
        continue;
      }
      if (seen.has(path)) {
        throw new CliError(`${folder}: two entries have the same name once Unicode is normalised: ${path}`);
      }
      seen.add(path);
      if (entry.isDirectory()) pending.push(here);
      else if (entry.isFile()) out.files.set(path, join(folder, ...here));
      else out.irregular.push(path);
    }
  }
  out.irregular.sort();
  out.excluded.sort();
  return out;
}

async function hashListing(files: Map<string, string>): Promise<ManifestEntry[]> {
  const work = [...files];
  const out: ManifestEntry[] = new Array(work.length);
  let next = 0;
  const worker = async () => {
    while (next < work.length) {
      const i = next++;
      const [path, real] = work[i]!;
      out[i] = { path, ...(await hashFile(real)) };
    }
  };
  await Promise.all(Array.from({ length: HASH_CONCURRENCY }, worker));
  return out;
}

export interface FolderManifest {
  /** The list was already there, signed by someone else before. */
  reused?: boolean;
  text: string;
  count: number;
  bytes: number;
  exclude: string[];
  excluded: string[];
}

export async function buildFolderManifest(folder: string, extraExcludes: readonly string[] = []): Promise<FolderManifest> {
  const exclude = [...DEFAULT_EXCLUDES, ...parseExcludes(extraExcludes)];
  const listing = listFolder(folder, exclude);
  if (listing.irregular.length > 0) {
    const shown = listing.irregular.slice(0, 5).join(', ');
    const more = listing.irregular.length > 5 ? ` and ${listing.irregular.length - 5} more` : '';
    throw new CliError(
      `${folder} contains links or special files, which cannot be signed: ${shown}${more}. ` +
        'Remove them, or leave them out with --exclude <pattern>.',
    );
  }
  if (listing.files.size === 0) throw new CliError(`${folder} has no files to sign`);
  const files = await hashListing(listing.files);
  return {
    text: serializeManifest({ folder: basename(resolve(folder)), exclude, files }),
    count: files.length,
    bytes: files.reduce((sum, f) => sum + f.size, 0),
    exclude,
    excluded: listing.excluded,
  };
}

export function parseExcludes(patterns: readonly string[]): string[] {
  return patterns.map((p) => {
    try {
      // On Windows people type "\"; manifests always use "/".
      return normalizeExclude(sep === '\\' ? p.replaceAll('\\', '/') : p);
    } catch (e) {
      throw new CliError((e as Error).message);
    }
  });
}

export interface FolderCheck extends FolderDiff {
  /** Present in the folder but left out of the signature. */
  excluded: string[];
}

export async function checkFolder(folder: string, manifest: Manifest): Promise<FolderCheck> {
  const listing = listFolder(folder, manifest.exclude);
  const diff = compareWithManifest(manifest, await hashListing(listing.files), listing.irregular);
  for (const list of [diff.changed, diff.missing, diff.added]) list.sort();
  return { ...diff, excluded: listing.excluded };
}

/** True if `path` is inside `folder`. */
export function isInside(folder: string, path: string, key: (p: string) => string): boolean {
  const top = key(folder);
  let cur = key(dirname(resolve(path)));
  for (;;) {
    if (cur === top) return true;
    const up = dirname(cur);
    if (up === cur) return false;
    cur = up;
  }
}
