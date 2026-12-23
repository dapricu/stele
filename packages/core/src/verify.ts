import { addressFromPQKey } from 'algosdk';
import { bytesEqual, toHex, utf8 } from './bytes.js';
import { fingerprint, leafHash } from './hash.js';
import { rootFromPath, verifyPath } from './merkle.js';
import { decodeNote, NoteError } from './note.js';
import { NETWORKS, type NetworkName, type Receipt } from './receipt.js';

/** Scheme id algod uses for Falcon-1024 PQ signatures ("f1"). */
export const FALCON_1024_SCHEME_ID = 'f1';

/**
 * A confirmed transaction as read from the chain, reduced to what Stele
 * needs. Built from an indexer response by `normalizeIndexerTransaction`.
 */
export interface ChainTransaction {
  id: string;
  /** Optional: indexers do not always include it. The hash is authoritative. */
  genesisId?: string;
  genesisHash: string;
  type: string;
  sender: string;
  receiver?: string;
  amount?: bigint;
  closeRemainderTo?: string;
  /** Set when the sender account was rekeyed: the address that authorised this txn. */
  authAddr?: string;
  note: Uint8Array;
  confirmedRound: number;
  /** Block timestamp, seconds since epoch. */
  roundTime?: number;
  signature: ChainSignature;
}

export type ChainSignature =
  | {
      kind: 'pq';
      scheme: string;
      publicKey: Uint8Array;
      salt: number;
      /**
       * Result of checking the signature locally over the transaction bytes.
       * Only set when the raw transaction was available (from a block);
       * undefined when the source (an indexer) gave no way to check it.
       */
      verified?: boolean;
    }
  | { kind: 'ed25519' }
  | { kind: 'multisig' }
  | { kind: 'logicsig' }
  | { kind: 'none' };

export type VerifyResult =
  | {
      valid: true;
      txid: string;
      signer: string;
      /** Auth address, if different from signer (rekeyed account). */
      authorizer?: string;
      round: number;
      timestamp?: Date;
      alg: string;
      n: number;
      tag?: string;
      /** True if the Falcon signature was verified here, not just reported by a server. */
      signatureVerifiedLocally: boolean;
      warnings: string[];
    }
  | { valid: false; reason: string };

function fail(reason: string): VerifyResult {
  return { valid: false, reason };
}

/**
 * README "Protocol > Verification" steps 1, 2 and 4: everything except fetching. Pure function:
 * given the file bytes, its receipt and the transaction fetched by txid,
 * decide whether the attestation holds.
 */
export interface VerifyOptions {
  /**
   * Refuse unless the Falcon signature was verified locally (transaction read
   * from a raw block via `findTransactionInBlock`). Default: false.
   */
  requireLocalSignatureCheck?: boolean;
}

/** A file given by its SHA-512 instead of its bytes (e.g. hashed by streaming). */
export interface FileDigest {
  sha512: Uint8Array;
}

export function verifyAttestation(
  file: Uint8Array | FileDigest,
  receipt: Receipt,
  tx: ChainTransaction,
  options: VerifyOptions = {},
): VerifyResult {
  const warnings: string[] = [];

  // 1. Recompute h and the leaf.
  const h = file instanceof Uint8Array ? fingerprint(file) : file.sha512;
  if (h.length !== 64) return fail('file digest must be 64 bytes of SHA-512');
  if (!bytesEqual(h, receipt.file.hash)) {
    return fail('file does not match the receipt: its SHA-512 differs (file was changed, or wrong receipt)');
  }
  const leaf = leafHash(receipt.salt, h);

  // 3 (checked here). Transaction identity.
  if (tx.id !== receipt.txid) return fail(`fetched transaction ${tx.id} is not the receipt's ${receipt.txid}`);
  // 4a. Network and shape: a 0-ALGO self-payment by the receipt's signer.
  const shape = checkSelfPayment(tx, receipt.network, receipt.signer);
  if (shape) return fail(shape);

  // 4b. Note.
  let note;
  try {
    note = decodeNote(tx.note);
  } catch (e) {
    if (e instanceof NoteError) return fail(`note: ${e.message}`);
    throw e;
  }
  if (note.kind !== 'attestation') return fail(`transaction is a Stele ${NOTE_NAMES[note.kind]}, not an attestation`);
  if (note.alg !== receipt.alg) return fail(`note alg "${note.alg}" differs from the receipt's "${receipt.alg}"`);

  // 2 + 4c. Merkle path to the on-chain root.
  if (receipt.merkle.index >= note.n) {
    return fail(`receipt leaf index ${receipt.merkle.index} is outside the batch of ${note.n}`);
  }
  if (!verifyPath(leaf, receipt.merkle.path, receipt.merkle.index, note.n, note.root)) {
    const got = toHex(rootFromPath(leaf, receipt.merkle.path));
    return fail(`Merkle root mismatch: receipt leads to ${got.slice(0, 16)}…, chain has ${toHex(note.root).slice(0, 16)}…`);
  }

  // 4d. Authorised by Falcon-1024, not Ed25519.
  const auth = checkFalconAuthority(tx, Boolean(options.requireLocalSignatureCheck));
  if ('reason' in auth) return fail(auth.reason);

  if (receipt.round !== tx.confirmedRound) {
    warnings.push(`receipt says round ${receipt.round}, chain says ${tx.confirmedRound}; using the chain`);
  }
  if (tx.authAddr && tx.authAddr !== tx.sender) {
    warnings.push(`account is rekeyed; authorised by Falcon key of ${tx.authAddr}`);
  }

  return {
    valid: true,
    txid: tx.id,
    signer: tx.sender,
    ...(tx.authAddr && tx.authAddr !== tx.sender ? { authorizer: tx.authAddr } : {}),
    round: tx.confirmedRound,
    ...(tx.roundTime !== undefined ? { timestamp: new Date(tx.roundTime * 1000) } : {}),
    alg: note.alg,
    n: note.n,
    ...(note.tag !== undefined ? { tag: note.tag } : {}),
    signatureVerifiedLocally: auth.verifiedLocally,
    warnings,
  };
}

const NOTE_NAMES = { revocation: 'revocation', link: 'identity declaration', unlink: 'identity declaration', log: 'log anchor' } as const;

/** Why `tx` is not a 0-ALGO self-payment by `signer` on `network`; undefined if it is one. */
export function checkSelfPayment(tx: ChainTransaction, network: NetworkName, signer: string): string | undefined {
  const net = NETWORKS[network];
  if (tx.genesisHash !== net.genesisHash || (tx.genesisId !== undefined && tx.genesisId !== net.genesisId)) {
    return `transaction is on ${tx.genesisId ?? `genesis ${tx.genesisHash}`}, but the receipt says ${network}`;
  }
  if (tx.type !== 'pay') return `transaction type is "${tx.type}", expected a payment`;
  if (tx.receiver !== tx.sender) return 'transaction is not a self-payment (sender != receiver)';
  if (tx.amount !== 0n) return 'attestation payment amount is not 0';
  if (tx.closeRemainderTo) return 'attestation payment closes the account (close-remainder-to set)';
  if (tx.sender !== signer) return `on-chain signer ${tx.sender} differs from the receipt's signer ${signer}`;
  return undefined;
}

/** Check that a Falcon-1024 key authorised `tx`, not Ed25519, and that it belongs to the authorising address. */
export function checkFalconAuthority(
  tx: ChainTransaction,
  requireLocal: boolean,
): { authorizer: string; verifiedLocally: boolean } | { reason: string } {
  const sig = tx.signature;
  if (sig.kind !== 'pq') return { reason: `transaction was authorised by ${sig.kind}, not a Falcon-1024 signature` };
  if (sig.scheme !== FALCON_1024_SCHEME_ID) {
    return { reason: `transaction uses post-quantum scheme "${sig.scheme}", not Falcon-1024 ("f1")` };
  }
  const authorizer = tx.authAddr ?? tx.sender;
  let derived;
  try {
    derived = addressFromPQKey(utf8(sig.scheme), sig.publicKey);
  } catch (e) {
    return { reason: `Falcon public key is malformed: ${(e as Error).message}` };
  }
  if (derived.salt !== sig.salt) return { reason: 'Falcon signature carries a non-canonical address salt' };
  if (sig.verified === false) return { reason: 'Falcon signature does not verify over the transaction bytes' };
  if (requireLocal && sig.verified !== true) {
    return { reason: 'Falcon signature could not be checked locally (raw transaction not available)' };
  }
  if (derived.address.toString() !== authorizer) {
    return { reason: 'Falcon public key in the signature does not belong to the authorising address' };
  }
  return { authorizer, verifiedLocally: sig.verified === true };
}

// ---------------------------------------------------------------------------
// Indexer JSON -> ChainTransaction

/**
 * Normalise the JSON body of `GET /v2/transactions/{txid}` from an Algorand
 * indexer (works with plain `fetch`, so it runs in browsers too).
 */
export function normalizeIndexerTransaction(body: unknown): ChainTransaction {
  const t = (body as { transaction?: any })?.transaction;
  if (!t || typeof t !== 'object') throw new Error('indexer response has no "transaction"');
  if (typeof t['confirmed-round'] !== 'number') throw new Error('transaction is not confirmed');
  const pay = t['payment-transaction'];
  const s = t.signature ?? {};
  let signature: ChainSignature;
  if (s.pqsig) {
    signature = {
      kind: 'pq',
      scheme: String(s.pqsig.scheme),
      publicKey: base64ToBytes(s.pqsig['public-key']),
      // canonical msgpack omits zero values, so a missing salt means 0
      salt: typeof s.pqsig.salt === 'number' ? s.pqsig.salt : 0,
    };
  } else if (s.sig) signature = { kind: 'ed25519' };
  else if (s.multisig) signature = { kind: 'multisig' };
  else if (s.logicsig) signature = { kind: 'logicsig' };
  else signature = { kind: 'none' };

  return {
    id: String(t.id),
    ...(t['genesis-id'] ? { genesisId: String(t['genesis-id']) } : {}),
    genesisHash: String(t['genesis-hash']),
    type: String(t['tx-type']),
    sender: String(t.sender),
    ...(pay ? { receiver: String(pay.receiver), amount: BigInt(pay.amount ?? 0) } : {}),
    ...(pay?.['close-remainder-to'] ? { closeRemainderTo: String(pay['close-remainder-to']) } : {}),
    ...(t['auth-addr'] ? { authAddr: String(t['auth-addr']) } : {}),
    note: t.note ? base64ToBytes(t.note) : new Uint8Array(),
    confirmedRound: t['confirmed-round'],
    ...(typeof t['round-time'] === 'number' ? { roundTime: t['round-time'] } : {}),
    signature,
  };
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Map([...B64].map((c, i) => [c, i]));

/** Standard base64 (with or without padding) to bytes; no Buffer/atob needed. */
export function base64ToBytes(s: unknown): Uint8Array {
  if (typeof s !== 'string') throw new Error('expected base64 string');
  const clean = s.replace(/=+$/, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buf = 0;
  let bits = 0;
  let o = 0;
  for (const c of clean) {
    const v = B64_LOOKUP.get(c);
    if (v === undefined) throw new Error('invalid base64');
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (buf >> bits) & 0xff;
    }
  }
  return out;
}
