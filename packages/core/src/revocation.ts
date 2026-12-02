import { concatBytes, utf8 } from './bytes.js';
import { NOTE_PREFIX, decodeNote } from './note.js';
import type { ChainTransaction } from './verify.js';

/**
 * Revocations (README: Protocol > Revocation).
 *
 * An identity publishes "stele1:" + msgpack({revoke_after: R, v: 1}) in a
 * 0-ALGO self-payment. Attestations by that address confirmed in a round
 * greater than R must be reported as revoked. R may be in the past (key
 * compromise discovered late) or the future (planned retirement).
 */
export interface Revocation {
  txid: string;
  /** Round the revocation itself was confirmed in. */
  round: number;
  revokeAfter: number;
  timestamp?: Date;
}

/**
 * Leading bytes of every canonical revocation note: the prefix, a 2-entry
 * map header, and the first (sorted) key "revoke_after". Indexers can search
 * for it, which is why signers must write revocation notes canonically.
 */
export const REVOCATION_NOTE_SEARCH_PREFIX = concatBytes(NOTE_PREFIX, new Uint8Array([0x82, 0xac]), utf8('revoke_after'));

/** Interpret a transaction as a revocation by `address`, or return undefined. */
export function revocationFromTransaction(tx: ChainTransaction, address: string): Revocation | undefined {
  if (tx.type !== 'pay' || tx.sender !== address || tx.receiver !== address || tx.amount !== 0n) return undefined;
  if (tx.closeRemainderTo) return undefined;
  let note;
  try {
    note = decodeNote(tx.note);
  } catch {
    return undefined;
  }
  if (note.kind !== 'revocation') return undefined;
  return {
    txid: tx.id,
    round: tx.confirmedRound,
    revokeAfter: note.revokeAfter,
    ...(tx.roundTime !== undefined ? { timestamp: new Date(tx.roundTime * 1000) } : {}),
  };
}

/** Revocations that cover an attestation confirmed in `attestationRound`. */
export function revocationsCovering(attestationRound: number, revocations: readonly Revocation[]): Revocation[] {
  return revocations
    .filter((r) => attestationRound > r.revokeAfter)
    .sort((a, b) => a.revokeAfter - b.revokeAfter || a.round - b.round);
}
