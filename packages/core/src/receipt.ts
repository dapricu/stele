import { fromHex, toHex } from './bytes.js';
import { HASH_LENGTH, SALT_LENGTH, isSupportedAlg, type FingerprintAlg } from './hash.js';
import type { MerkleStep } from './merkle.js';
import { PROTOCOL_VERSION } from './note.js';

/** Known Algorand networks, identified on-chain by genesis id + hash. */
export const NETWORKS = {
  testnet: { genesisId: 'testnet-v1.0', genesisHash: 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=' },
  mainnet: { genesisId: 'mainnet-v1.0', genesisHash: 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=' },
} as const;
export type NetworkName = keyof typeof NETWORKS;

/** In-memory receipt (bytes decoded). See README: Protocol > Receipt. */
export interface Receipt {
  protocol: 'stele';
  v: number;
  network: NetworkName;
  txid: string;
  /** Convenience copy; verifiers re-read it from the chain. */
  round: number;
  /** Convenience copy; verifiers re-read it from the chain. */
  signer: string;
  alg: FingerprintAlg;
  file: { name: string; hash: Uint8Array };
  salt: Uint8Array;
  merkle: { index: number; path: MerkleStep[] };
}

/** On-disk JSON shape of `<file>.stele.json`. */
export interface ReceiptJson {
  protocol: 'stele';
  v: number;
  network: string;
  txid: string;
  round: number;
  signer: string;
  alg: string;
  file: { name: string; hash: string };
  salt: string;
  merkle: { index: number; path: { side: 'left' | 'right'; hash: string }[] };
}

export class ReceiptError extends Error {}

export const RECEIPT_SUFFIX = '.stele.json';

export function receiptToJson(r: Receipt): ReceiptJson {
  return {
    protocol: 'stele',
    v: r.v,
    network: r.network,
    txid: r.txid,
    round: r.round,
    signer: r.signer,
    alg: r.alg,
    file: { name: r.file.name, hash: toHex(r.file.hash) },
    salt: toHex(r.salt),
    merkle: { index: r.merkle.index, path: r.merkle.path.map((s) => ({ side: s.side, hash: toHex(s.hash) })) },
  };
}

/** Pretty-printed JSON with a trailing newline, ready to write to disk. */
export function serializeReceipt(r: Receipt): string {
  return JSON.stringify(receiptToJson(r), null, 2) + '\n';
}

const TXID_RE = /^[A-Z2-7]{52}$/;
const ADDR_RE = /^[A-Z2-7]{58}$/;

/** Parse and validate a receipt from JSON text or an already-parsed object. */
export function parseReceipt(input: string | unknown): Receipt {
  let o: unknown = input;
  if (typeof input === 'string') {
    try {
      o = JSON.parse(input);
    } catch (e) {
      throw new ReceiptError(`receipt is not valid JSON: ${(e as Error).message}`);
    }
  }
  if (!isObj(o)) throw new ReceiptError('receipt must be a JSON object');
  if (o.protocol !== 'stele') throw new ReceiptError('not a Stele receipt (protocol != "stele")');
  if (o.v !== PROTOCOL_VERSION) throw new ReceiptError(`unsupported receipt version v=${JSON.stringify(o.v) ?? typeof o.v}`);
  if (typeof o.network !== 'string' || !Object.hasOwn(NETWORKS, o.network)) {
    throw new ReceiptError(`unknown network ${JSON.stringify(o.network)}`);
  }
  if (typeof o.txid !== 'string' || !TXID_RE.test(o.txid)) throw new ReceiptError('txid is malformed');
  if (typeof o.round !== 'number' || !Number.isSafeInteger(o.round) || o.round < 0) {
    throw new ReceiptError('round must be a non-negative integer');
  }
  if (typeof o.signer !== 'string' || !ADDR_RE.test(o.signer)) throw new ReceiptError('signer is not an Algorand address');
  if (!isSupportedAlg(o.alg)) throw new ReceiptError(`unsupported fingerprint alg ${JSON.stringify(o.alg)}`);
  if (!isObj(o.file) || typeof o.file.name !== 'string') throw new ReceiptError('file.name missing');
  const fileHash = hexField(o.file.hash, HASH_LENGTH, 'file.hash');
  const salt = hexField(o.salt, SALT_LENGTH, 'salt');
  if (!isObj(o.merkle)) throw new ReceiptError('merkle missing');
  const { index, path } = o.merkle;
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
    throw new ReceiptError('merkle.index must be a non-negative integer');
  }
  if (!Array.isArray(path)) throw new ReceiptError('merkle.path must be an array');
  const steps: MerkleStep[] = path.map((s: unknown, k: number) => {
    if (!isObj(s) || (s.side !== 'left' && s.side !== 'right')) {
      throw new ReceiptError(`merkle.path[${k}].side must be "left" or "right"`);
    }
    return { side: s.side, hash: hexField(s.hash, HASH_LENGTH, `merkle.path[${k}].hash`) };
  });
  return {
    protocol: 'stele',
    v: o.v,
    network: o.network as NetworkName,
    txid: o.txid,
    round: o.round,
    signer: o.signer,
    alg: o.alg,
    file: { name: o.file.name, hash: fileHash },
    salt,
    merkle: { index, path: steps },
  };
}

function isObj(x: unknown): x is Record<string, any> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function hexField(x: unknown, len: number, name: string): Uint8Array {
  if (typeof x !== 'string' || x.length !== len * 2) throw new ReceiptError(`${name} must be ${len} bytes of hex`);
  try {
    return fromHex(x);
  } catch {
    throw new ReceiptError(`${name} is not valid hex`);
  }
}
