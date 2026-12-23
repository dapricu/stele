import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import {
  LOG_SUFFIX,
  LogError,
  bytesEqual,
  parseLogChain,
  verifyLogOnline,
  type LogChain,
  type OnlineLogVerification,
} from '@stele/core';
import { CliError, nodeIdentityEnv } from './chain.js';
import { chainSources, forNetwork, type Config } from './config.js';

const MAX_LOG_FILE_BYTES = 200 * 1024 * 1024;

export function logPathFor(file: string): string {
  return file + LOG_SUFFIX;
}

export function readLogChain(path: string): LogChain {
  if (statSync(path).size > MAX_LOG_FILE_BYTES) throw new CliError(`${path} is too large to be a log file`);
  return parseLogChain(readFileSync(path, 'utf8'));
}

export interface PrefixState {
  /** SHA-512 of the first `size` bytes; undefined if the file is shorter. */
  hash?: Uint8Array;
  /** Line breaks in those bytes. */
  lines: number;
}

/**
 * SHA-512 of several beginnings of a file, in one pass. `sizes` must be
 * ascending. Also gives the size, hash and lines of all that was read.
 */
export async function hashPrefixes(path: string, sizes: readonly number[]): Promise<{ states: PrefixState[]; whole: PrefixState & { size: number } }> {
  const h = createHash('sha512');
  const states: PrefixState[] = [];
  let offset = 0;
  let lines = 0;
  const snapshot = () => new Uint8Array(h.copy().digest());
  const take = (part: Buffer) => {
    h.update(part);
    offset += part.length;
    for (let i = part.indexOf(10); i !== -1; i = part.indexOf(10, i + 1)) lines++;
  };
  const mark = () => {
    while (states.length < sizes.length && sizes[states.length] === offset) states.push({ hash: snapshot(), lines });
  };
  mark();
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    let rest = chunk as Buffer;
    while (states.length < sizes.length && sizes[states.length]! <= offset + rest.length) {
      const cut = sizes[states.length]! - offset;
      take(rest.subarray(0, cut));
      rest = rest.subarray(cut);
      mark();
    }
    take(rest);
  }
  const whole = { size: offset, hash: snapshot(), lines };
  while (states.length < sizes.length) states.push({ lines });
  return { states, whole };
}

export interface LogGap {
  ms: number;
  /** Between this anchor and the next one. */
  after: number;
}

export interface LogCheck {
  path: string;
  chain?: LogChain;
  /** The log file itself cannot be used. */
  broken?: string;
  /** The chain could not be asked. */
  unavailable?: string;
  online?: OnlineLogVerification;
  /** First anchor whose part of the file is no longer the same (its position in the list). */
  firstChanged?: number;
  /** The file is shorter than when that anchor was made. */
  shortened?: boolean;
  /** Lines the first changed part spans, counted in the file as it is now. */
  changedLines?: [number, number];
  whole?: { size: number; lines: number };
  /** Bytes and line breaks added since the last anchor. */
  added?: { bytes: number; lines: number };
  longestGap?: LogGap;
  /** Gaps longer than --every. */
  late: LogGap[];
  /** Nothing anchored since the last one for longer than --every. */
  stale?: boolean;
  lastAt?: Date;
}

export interface LogCheckOptions {
  skipRevocationCheck?: boolean;
  skipIdentityCheck?: boolean;
  /** Longest acceptable time between anchors, in milliseconds. */
  every?: number;
  onProgress?: (done: number, total: number) => void;
}

/** Compare a file with its log, and the log with Algorand. */
export async function checkLog(file: string, path: string, cfgIn: Config, opts: LogCheckOptions): Promise<LogCheck> {
  let chain: LogChain;
  try {
    chain = readLogChain(path);
  } catch (e) {
    if (e instanceof LogError) return { path, broken: e.message, late: [] };
    throw e;
  }
  const { states, whole } = await hashPrefixes(file, chain.anchors.map((a) => a.size));
  const out: LogCheck = { path, chain, whole: { size: whole.size, lines: whole.lines }, late: [] };
  const bad = chain.anchors.findIndex((a, i) => !states[i]!.hash || !bytesEqual(states[i]!.hash!, a.hash));
  const last = chain.anchors.at(-1)!;
  if (bad === -1) {
    out.added = { bytes: whole.size - last.size, lines: whole.lines - states.at(-1)!.lines };
  } else {
    out.firstChanged = bad;
    out.shortened = whole.size < last.size;
    const from = (bad === 0 ? 0 : states[bad - 1]!.lines) + 1;
    out.changedLines = [from, Math.max(from, states[bad]!.hash ? states[bad]!.lines : whole.lines)];
  }

  const cfg = forNetwork(cfgIn, chain.network);
  try {
    out.online = await verifyLogOnline(chain, {
      sources: chainSources(cfg),
      skipRevocationCheck: opts.skipRevocationCheck,
      identity: opts.skipIdentityCheck ? false : nodeIdentityEnv,
      onProgress: opts.onProgress,
    });
  } catch (e) {
    out.unavailable = (e as Error).message;
    return out;
  }
  const times = out.online.anchors.map((a) => a.timestamp?.getTime());
  for (let i = 0; i + 1 < times.length; i++) {
    if (times[i] === undefined || times[i + 1] === undefined) continue;
    const gap = { ms: times[i + 1]! - times[i]!, after: i + 1 };
    if (!out.longestGap || gap.ms > out.longestGap.ms) out.longestGap = gap;
    if (opts.every !== undefined && gap.ms > opts.every) out.late.push(gap);
  }
  if (times.at(-1) !== undefined) {
    out.lastAt = new Date(times.at(-1)!);
    if (opts.every !== undefined) out.stale = Date.now() - times.at(-1)! > opts.every;
  }
  return out;
}

/** The anchors whose part of the file is still the same, without asking the network. */
export async function intactAnchors(file: string, path: string): Promise<LogChain['anchors']> {
  let chain: LogChain;
  try {
    chain = readLogChain(path);
  } catch (e) {
    if (e instanceof LogError) return [];
    throw e;
  }
  const { states } = await hashPrefixes(file, chain.anchors.map((a) => a.size));
  const bad = chain.anchors.findIndex((a, i) => !states[i]!.hash || !bytesEqual(states[i]!.hash!, a.hash));
  return bad === -1 ? chain.anchors : chain.anchors.slice(0, bad);
}

export function hasLog(file: string): boolean {
  return existsSync(logPathFor(file));
}

/** "30m", "12h", "1d", "2w" in milliseconds. */
export function parseEvery(text: string): number {
  const m = /^(\d{1,5})\s*([mhdw])$/.exec(text.trim());
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m?.[2] as 'm' | 'h' | 'd' | 'w'];
  if (!m || !unit || Number(m[1]) === 0) throw new CliError(`--every must be a time like 12h, 1d or 2w, not ${JSON.stringify(text)}`);
  return Number(m[1]) * unit;
}

export function fmtDuration(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h${min % 60 ? ` ${min % 60} min` : ''}`;
  const d = Math.floor(h / 24);
  return `${d} days${h % 24 ? ` ${h % 24} h` : ''}`;
}
