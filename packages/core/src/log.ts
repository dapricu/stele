import { concatBytes, fromHex, toHex, utf8 } from './bytes.js';
import { HASH_LENGTH, SALT_LENGTH, fingerprint } from './hash.js';
import { LOG_ID_LENGTH, NOTE_PREFIX, decodeNote } from './note.js';
import { NETWORKS, type NetworkName } from './receipt.js';
import { checkFalconAuthority, checkSelfPayment, type ChainTransaction } from './verify.js';

/**
 * Logs (README: Protocol > Logs): files that only ever grow, signed again and
 * again. Each anchor covers the first `size` bytes of the file and the anchor
 * before it, so changing anything already anchored breaks every later one.
 *
 * On-chain, each anchor names its log and its number in PUBLIC. That is what
 * lets a verifier find anchors that were left out of the chain file, and two
 * different histories published under the same log.
 *
 * This module is pure (no I/O); see online.ts for the checks against Algorand.
 */

export const LOG_VERSION = 1;
export const LOG_SUFFIX = '.stele-log.json';
export const LOG_DOMAIN = utf8('stele-log');

export interface LogAnchor {
  /** 1, 2, 3… without gaps. */
  seq: number;
  txid: string;
  /** Convenience copy; verifiers re-read it from the chain. */
  round: number;
  /** Bytes of the file covered, from its start. */
  size: number;
  /** SHA-512 of those bytes. */
  hash: Uint8Array;
  salt: Uint8Array;
}

export interface LogChain {
  v: number;
  network: NetworkName;
  signer: string;
  /** 32 random bytes, chosen with the first anchor. Public. */
  id: Uint8Array;
  file: { name: string };
  anchors: LogAnchor[];
}

export class LogError extends Error {}

/** `root = SHA-512("stele-log" ‖ id ‖ salt ‖ previous root ‖ seq ‖ size ‖ hash)`; numbers as 8 bytes, big-endian. */
export function logRoot(id: Uint8Array, previous: Uint8Array | undefined, a: Pick<LogAnchor, 'seq' | 'size' | 'hash' | 'salt'>): Uint8Array {
  const prev = previous ?? new Uint8Array(HASH_LENGTH);
  for (const [name, bytes, length] of [
    ['id', id, LOG_ID_LENGTH],
    ['salt', a.salt, SALT_LENGTH],
    ['previous root', prev, HASH_LENGTH],
    ['hash', a.hash, HASH_LENGTH],
  ] as const) {
    if (bytes.length !== length) throw new LogError(`${name} must be ${length} bytes`);
  }
  return fingerprint(concatBytes(LOG_DOMAIN, id, a.salt, prev, u64(a.seq), u64(a.size), a.hash));
}

/** The root of every anchor, in order, as the chain file implies them. */
export function logRoots(chain: Pick<LogChain, 'id' | 'anchors'>): Uint8Array[] {
  const roots: Uint8Array[] = [];
  for (const a of chain.anchors) roots.push(logRoot(chain.id, roots.at(-1), a));
  return roots;
}

export function serializeLogChain(c: LogChain): string {
  const anchors = c.anchors.map((a) =>
    JSON.stringify({ seq: a.seq, txid: a.txid, round: a.round, size: a.size, hash: toHex(a.hash), salt: toHex(a.salt) }),
  );
  const text =
    `{\n  "stele-log": ${LOG_VERSION},\n` +
    `  "network": ${JSON.stringify(c.network)},\n` +
    `  "signer": ${JSON.stringify(c.signer)},\n` +
    `  "id": "${toHex(c.id)}",\n` +
    `  "alg": "sha512",\n` +
    `  "file": ${JSON.stringify({ name: c.file.name })},\n` +
    `  "anchors": [\n${anchors.map((a) => '    ' + a).join(',\n')}\n  ]\n}\n`;
  parseLogChain(text);
  return text;
}

export function parseLogChain(text: string): LogChain {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch (e) {
    throw new LogError(`log file is not valid JSON: ${(e as Error).message}`);
  }
  if (!isObj(o) || !('stele-log' in o)) throw new LogError('not a Stele log file');
  if (o['stele-log'] !== LOG_VERSION) throw new LogError(`unsupported log version ${JSON.stringify(o['stele-log'])}`);
  if (typeof o.network !== 'string' || !Object.hasOwn(NETWORKS, o.network)) throw new LogError(`unknown network ${JSON.stringify(o.network)}`);
  if (typeof o.signer !== 'string' || !/^[A-Z2-7]{58}$/.test(o.signer)) throw new LogError('signer is not an Algorand address');
  if (o.alg !== 'sha512') throw new LogError(`unsupported fingerprint alg ${JSON.stringify(o.alg)}`);
  const id = hexField(o.id, LOG_ID_LENGTH, 'id');
  if (!isObj(o.file) || typeof o.file.name !== 'string') throw new LogError('file.name missing');
  if (!Array.isArray(o.anchors) || o.anchors.length === 0) throw new LogError('anchors must be a non-empty array');
  let size = 0;
  const anchors = o.anchors.map((a: unknown, i: number): LogAnchor => {
    const at = `anchors[${i}]`;
    if (!isObj(a)) throw new LogError(`${at} must be an object`);
    if (a.seq !== i + 1) throw new LogError(`${at}.seq must be ${i + 1}: anchors are numbered without gaps`);
    if (typeof a.txid !== 'string' || !/^[A-Z2-7]{52}$/.test(a.txid)) throw new LogError(`${at}.txid is malformed`);
    if (!isCount(a.round)) throw new LogError(`${at}.round must be a non-negative integer`);
    if (!isCount(a.size) || a.size < size) throw new LogError(`${at}.size must be an integer, and never smaller than the one before`);
    size = a.size;
    return {
      seq: i + 1,
      txid: a.txid,
      round: a.round,
      size: a.size,
      hash: hexField(a.hash, HASH_LENGTH, `${at}.hash`),
      salt: hexField(a.salt, SALT_LENGTH, `${at}.salt`),
    };
  });
  return { v: LOG_VERSION, network: o.network as NetworkName, signer: o.signer, id, file: { name: o.file.name }, anchors };
}

/** Leading bytes of every canonical anchor note of one log, for indexer searches. */
export function logNoteSearchPrefix(id: Uint8Array): Uint8Array {
  return concatBytes(
    NOTE_PREFIX,
    new Uint8Array([0x85, 0xa3]), utf8('alg'), new Uint8Array([0xa6]), utf8('sha512'),
    new Uint8Array([0xa3]), utf8('log'), new Uint8Array([0xc4, LOG_ID_LENGTH]), id,
  );
}

export interface OnChainAnchor {
  seq: number;
  root: Uint8Array;
  txid: string;
  round: number;
  timestamp?: Date;
  authorizer?: string;
}

/**
 * Read a transaction as an anchor of log `id` by `signer`: a 0-ALGO
 * self-payment with a log note, authorised by a locally verified Falcon-1024
 * signature. Anything else gives the reason it is not one.
 */
export function readLogAnchor(
  tx: ChainTransaction,
  want: { network: NetworkName; signer: string; id: Uint8Array },
): { anchor: OnChainAnchor } | { reason: string } {
  const shape = checkSelfPayment(tx, want.network, want.signer);
  if (shape) return { reason: shape };
  let note;
  try {
    note = decodeNote(tx.note);
  } catch (e) {
    return { reason: `note: ${(e as Error).message}` };
  }
  if (note.kind !== 'log') return { reason: 'transaction is not a log anchor' };
  if (toHex(note.log) !== toHex(want.id)) return { reason: 'transaction belongs to a different log' };
  const auth = checkFalconAuthority(tx, true);
  if ('reason' in auth) return auth;
  return {
    anchor: {
      seq: note.seq,
      root: note.root,
      txid: tx.id,
      round: tx.confirmedRound,
      ...(tx.roundTime !== undefined ? { timestamp: new Date(tx.roundTime * 1000) } : {}),
      ...(auth.authorizer !== tx.sender ? { authorizer: auth.authorizer } : {}),
    },
  };
}

function u64(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new LogError('expected a non-negative integer');
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(n));
  return out;
}

function isCount(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
}

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function hexField(x: unknown, length: number, name: string): Uint8Array {
  if (typeof x !== 'string' || x.length !== length * 2 || !/^[0-9a-f]+$/.test(x)) throw new LogError(`${name} must be ${length} bytes of lowercase hex`);
  return fromHex(x);
}
