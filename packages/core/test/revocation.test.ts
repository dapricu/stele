import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  NETWORKS,
  REVOCATION_NOTE_SEARCH_PREFIX,
  buildReceipts,
  bytesEqual,
  encodeAttestationNote,
  encodeRevocationNote,
  fingerprint,
  fromHex,
  prepareAttestation,
  revocationFromTransaction,
  revocationsCovering,
  utf8,
  verifyAttestation,
  type ChainTransaction,
} from '../src/index.js';

const ADDR = 'A'.repeat(58);
const vectors = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'test-vectors', 'vectors.json'), 'utf8'));
const startsWith = (b: Uint8Array, p: Uint8Array) => b.length >= p.length && bytesEqual(b.subarray(0, p.length), p);

const tx = (patch: Partial<ChainTransaction> = {}): ChainTransaction => ({
  id: 'R'.repeat(52),
  genesisHash: NETWORKS.testnet.genesisHash,
  type: 'pay',
  sender: ADDR,
  receiver: ADDR,
  amount: 0n,
  note: encodeRevocationNote(1000),
  confirmedRound: 2000,
  roundTime: 1_796_000_000,
  signature: { kind: 'pq', scheme: 'f1', publicKey: new Uint8Array(), salt: 0, verified: true },
  ...patch,
});

describe('revocation search prefix', () => {
  it('matches every canonical revocation note in the test vectors', () => {
    for (const r of vectors.revocations) expect(startsWith(fromHex(r.note), REVOCATION_NOTE_SEARCH_PREFIX)).toBe(true);
  });
  it('does not match attestation notes', () => {
    for (const v of vectors.single) expect(startsWith(fromHex(v.note), REVOCATION_NOTE_SEARCH_PREFIX)).toBe(false);
    expect(startsWith(encodeAttestationNote({ root: new Uint8Array(64), n: 1 }), REVOCATION_NOTE_SEARCH_PREFIX)).toBe(false);
  });
});

describe('revocationFromTransaction', () => {
  it('reads a revocation self-payment', () => {
    expect(revocationFromTransaction(tx(), ADDR)).toEqual({
      txid: 'R'.repeat(52),
      round: 2000,
      revokeAfter: 1000,
      timestamp: new Date(1_796_000_000 * 1000),
    });
  });
  it('ignores anything that is not a 0-ALGO revocation self-payment by that address', () => {
    const other = 'B'.repeat(58);
    expect(revocationFromTransaction(tx(), other)).toBeUndefined();
    expect(revocationFromTransaction(tx({ receiver: other }), ADDR)).toBeUndefined();
    expect(revocationFromTransaction(tx({ amount: 5n }), ADDR)).toBeUndefined();
    expect(revocationFromTransaction(tx({ closeRemainderTo: other }), ADDR)).toBeUndefined();
    expect(revocationFromTransaction(tx({ type: 'axfer' }), ADDR)).toBeUndefined();
    expect(revocationFromTransaction(tx({ note: encodeAttestationNote({ root: new Uint8Array(64), n: 1 }) }), ADDR)).toBeUndefined();
    expect(revocationFromTransaction(tx({ note: utf8('stele1:garbage') }), ADDR)).toBeUndefined();
  });
});

describe('revocationsCovering', () => {
  const r = (revokeAfter: number, round = 5000) => ({ txid: `T${revokeAfter}`.padEnd(52, 'X'), round, revokeAfter });
  it('covers attestations strictly after the revoke_after round', () => {
    expect(revocationsCovering(1000, [r(1000)])).toEqual([]); // same round: not covered
    expect(revocationsCovering(1001, [r(1000)])).toHaveLength(1);
    expect(revocationsCovering(999, [r(1000)])).toEqual([]);
  });
  it('applies retroactive and future revocations, earliest first', () => {
    const list = [r(3000, 2500), r(500, 9000), r(2000, 2100)];
    expect(revocationsCovering(2500, list).map((x) => x.revokeAfter)).toEqual([500, 2000]);
    expect(revocationsCovering(10, list)).toEqual([]);
  });
});

describe('verifyAttestation with a precomputed digest', () => {
  it('gives the same answer as with the bytes', () => {
    const bytes = utf8('stream me');
    const prep = prepareAttestation([{ name: 'a', hash: fingerprint(bytes) }]);
    const receipt = buildReceipts(prep, { network: 'testnet', txid: 'Z'.repeat(52), round: 7, signer: ADDR })[0]!;
    const t = tx({ id: 'Z'.repeat(52), note: prep.note, confirmedRound: 7, signature: { kind: 'ed25519' } });
    const a = verifyAttestation(bytes, receipt, t);
    const b = verifyAttestation({ sha512: fingerprint(bytes) }, receipt, t);
    expect(b).toEqual(a);
    expect(verifyAttestation({ sha512: new Uint8Array(10) }, receipt, t)).toMatchObject({ valid: false });
  });
  it('prepareAttestation rejects inputs with neither bytes nor a 64-byte hash', () => {
    expect(() => prepareAttestation([{ name: 'x' }])).toThrow(/SHA-512/);
    expect(() => prepareAttestation([{ name: 'x', hash: new Uint8Array(32) }])).toThrow(/SHA-512/);
  });
});
