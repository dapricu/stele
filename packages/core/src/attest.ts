import { fingerprint, generateSalt, leafHash, type FingerprintAlg } from './hash.js';
import { MerkleTree, type MerkleStep } from './merkle.js';
import { encodeAttestationNote } from './note.js';
import type { NetworkName, Receipt } from './receipt.js';
import { PROTOCOL_VERSION } from './note.js';

export interface FileInput {
  /** File name as it should appear in the receipt (not part of the fingerprint). */
  name: string;
  /** The file's bytes, or... */
  bytes?: Uint8Array;
  /** ...its SHA-512, computed elsewhere (e.g. by streaming a large file). */
  hash?: Uint8Array;
  /** Fixed salt, only for test vectors. Omit to draw 32 random bytes. */
  salt?: Uint8Array;
}

export interface PreparedItem {
  name: string;
  hash: Uint8Array;
  salt: Uint8Array;
  leaf: Uint8Array;
  index: number;
  path: MerkleStep[];
}

export interface PreparedAttestation {
  alg: FingerprintAlg;
  root: Uint8Array;
  n: number;
  tag?: string;
  /** Full note field bytes ("stele1:" + msgpack). */
  note: Uint8Array;
  items: PreparedItem[];
}

/** Sign flow steps 1-2 plus note encoding: fingerprint, salt, tree, note. Pure; no I/O. */
export function prepareAttestation(files: readonly FileInput[], opts: { tag?: string } = {}): PreparedAttestation {
  if (files.length === 0) throw new Error('nothing to sign');
  const pre = files.map((f) => {
    const hash = f.hash ?? (f.bytes ? fingerprint(f.bytes) : undefined);
    if (!hash || hash.length !== 64) throw new Error(`file ${f.name}: give its bytes or its 64-byte SHA-512`);
    const salt = f.salt ?? generateSalt();
    return { name: f.name, hash, salt, leaf: leafHash(salt, hash) };
  });
  const tree = new MerkleTree(pre.map((p) => p.leaf));
  const note = encodeAttestationNote({ root: tree.root, n: tree.size, alg: 'sha512', tag: opts.tag });
  return {
    alg: 'sha512',
    root: tree.root,
    n: tree.size,
    ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
    note,
    items: pre.map((p, index) => ({ ...p, index, path: tree.proof(index) })),
  };
}

/** Build one receipt per file once the transaction is confirmed. */
export function buildReceipts(
  prepared: PreparedAttestation,
  chain: { network: NetworkName; txid: string; round: number; signer: string },
): Receipt[] {
  return prepared.items.map((it) => ({
    protocol: 'stele',
    v: PROTOCOL_VERSION,
    network: chain.network,
    txid: chain.txid,
    round: chain.round,
    signer: chain.signer,
    alg: prepared.alg,
    file: { name: it.name, hash: it.hash },
    salt: it.salt,
    merkle: { index: it.index, path: it.path },
  }));
}
