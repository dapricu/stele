import { falcon1024 } from '@algorandfoundation/falcon-wasm';
import { addressFromPQKey } from 'algosdk';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  NETWORKS,
  buildReceipts,
  encodeAttestationNote,
  encodeRevocationNote,
  normalizeIndexerTransaction,
  prepareAttestation,
  utf8,
  verifyAttestation,
  type ChainTransaction,
  type Receipt,
} from '../src/index.js';

// Deterministic test-only Falcon keys (fixed seeds; never fund these).
const keyA = falcon1024.generateKey(new Uint8Array(32).fill(1));
const keyB = falcon1024.generateKey(new Uint8Array(32).fill(2));
const F1 = utf8('f1');
const addrA = addressFromPQKey(F1, keyA.publicKey);
const addrB = addressFromPQKey(F1, keyB.publicKey);
const TXID = 'T'.repeat(52);
const FILE = utf8('the quick brown fox\n');

let receipt: Receipt;
let baseTx: ChainTransaction;

beforeAll(() => {
  const prep = prepareAttestation([{ name: 'fox.txt', bytes: FILE }], { tag: 'demo' });
  receipt = buildReceipts(prep, { network: 'testnet', txid: TXID, round: 1000, signer: addrA.address.toString() })[0]!;
  baseTx = {
    id: TXID,
    genesisId: NETWORKS.testnet.genesisId,
    genesisHash: NETWORKS.testnet.genesisHash,
    type: 'pay',
    sender: addrA.address.toString(),
    receiver: addrA.address.toString(),
    amount: 0n,
    note: prep.note,
    confirmedRound: 1000,
    roundTime: 1_790_000_000,
    signature: { kind: 'pq', scheme: 'f1', publicKey: keyA.publicKey, salt: addrA.salt },
  };
});

const tx = (patch: Partial<ChainTransaction>): ChainTransaction => ({ ...baseTx, ...patch });
const reason = (r: ReturnType<typeof verifyAttestation>) => (r.valid ? 'VALID' : r.reason);

describe('verifyAttestation', () => {
  it('accepts a correct Falcon-signed attestation', () => {
    const r = verifyAttestation(FILE, receipt, baseTx);
    expect(r).toMatchObject({ valid: true, signer: addrA.address.toString(), round: 1000, tag: 'demo', n: 1, warnings: [] });
    if (r.valid) expect(r.timestamp?.toISOString()).toBe('2026-09-21T14:13:20.000Z');
  });

  it('rejects a modified file', () => {
    expect(reason(verifyAttestation(utf8('the quick brown fox!\n'), receipt, baseTx))).toMatch(/SHA-512 differs/);
  });

  it('rejects a receipt with the wrong salt (leaf mismatch)', () => {
    const r2 = { ...receipt, salt: new Uint8Array(32) };
    expect(reason(verifyAttestation(FILE, r2, baseTx))).toMatch(/Merkle root mismatch/);
  });

  it('rejects Ed25519, multisig and logicsig authorisation', () => {
    for (const kind of ['ed25519', 'multisig', 'logicsig', 'none'] as const) {
      expect(reason(verifyAttestation(FILE, receipt, tx({ signature: { kind } })))).toMatch(/not a Falcon-1024/);
    }
  });

  it('rejects another PQ scheme', () => {
    const sig = { ...(baseTx.signature as any), scheme: 'f5' };
    expect(reason(verifyAttestation(FILE, receipt, tx({ signature: sig })))).toMatch(/scheme "f5"/);
  });

  it('rejects a Falcon key that does not belong to the sender', () => {
    const sig = { kind: 'pq' as const, scheme: 'f1', publicKey: keyB.publicKey, salt: addrB.salt };
    expect(reason(verifyAttestation(FILE, receipt, tx({ signature: sig })))).toMatch(/does not belong/);
  });

  it('rejects a non-canonical address salt', () => {
    const sig = { ...(baseTx.signature as any), salt: addrA.salt + 1 };
    expect(reason(verifyAttestation(FILE, receipt, tx({ signature: sig })))).toMatch(/non-canonical/);
  });

  it('accepts a rekeyed account authorised by a Falcon key, with a warning', () => {
    const sig = { kind: 'pq' as const, scheme: 'f1', publicKey: keyB.publicKey, salt: addrB.salt };
    const r = verifyAttestation(FILE, receipt, tx({ signature: sig, authAddr: addrB.address.toString() }));
    expect(r).toMatchObject({ valid: true, authorizer: addrB.address.toString() });
    if (r.valid) expect(r.warnings.join()).toMatch(/rekeyed/);
  });

  it('checks the transaction shape', () => {
    const other = addrB.address.toString();
    expect(reason(verifyAttestation(FILE, receipt, tx({ type: 'axfer' })))).toMatch(/payment/);
    expect(reason(verifyAttestation(FILE, receipt, tx({ receiver: other })))).toMatch(/self-payment/);
    expect(reason(verifyAttestation(FILE, receipt, tx({ amount: 1n })))).toMatch(/amount/);
    expect(reason(verifyAttestation(FILE, receipt, tx({ closeRemainderTo: other })))).toMatch(/closes/);
    expect(reason(verifyAttestation(FILE, receipt, tx({ sender: other, receiver: other })))).toMatch(/signer/);
    expect(reason(verifyAttestation(FILE, receipt, tx({ id: 'X'.repeat(52) })))).toMatch(/not the receipt/);
  });

  it('checks the network by genesis hash; genesis id is optional', () => {
    const noId = tx({});
    delete noId.genesisId;
    expect(verifyAttestation(FILE, receipt, noId).valid).toBe(true);
    const wrongHash = tx({ genesisHash: NETWORKS.mainnet.genesisHash });
    delete wrongHash.genesisId;
    expect(reason(verifyAttestation(FILE, receipt, wrongHash))).toMatch(/genesis wGHE2/);
    const r = verifyAttestation(FILE, receipt, tx({ genesisId: NETWORKS.mainnet.genesisId, genesisHash: NETWORKS.mainnet.genesisHash }));
    expect(reason(r)).toMatch(/mainnet-v1.0/);
  });

  it('checks the note', () => {
    expect(reason(verifyAttestation(FILE, receipt, tx({ note: utf8('hello') })))).toMatch(/stele1:/);
    expect(reason(verifyAttestation(FILE, receipt, tx({ note: encodeRevocationNote(5) })))).toMatch(/revocation/);
    const otherRoot = encodeAttestationNote({ root: new Uint8Array(64), n: 1 });
    expect(reason(verifyAttestation(FILE, receipt, tx({ note: otherRoot })))).toMatch(/Merkle root mismatch/);
  });

  it('warns (but trusts the chain) when the receipt round is off', () => {
    const r = verifyAttestation(FILE, { ...receipt, round: 999 }, baseTx);
    expect(r).toMatchObject({ valid: true, round: 1000 });
    if (r.valid) expect(r.warnings.join()).toMatch(/round 999/);
  });
});

describe('normalizeIndexerTransaction', () => {
  it('reads the indexer JSON shape of a Falcon-signed payment', () => {
    const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
    const body = {
      'current-round': 1100,
      transaction: {
        id: TXID,
        'genesis-id': 'testnet-v1.0',
        'genesis-hash': NETWORKS.testnet.genesisHash,
        'tx-type': 'pay',
        sender: baseTx.sender,
        'payment-transaction': { amount: 0, receiver: baseTx.sender, 'close-amount': 0 },
        note: b64(baseTx.note),
        'confirmed-round': 1000,
        'round-time': 1_790_000_000,
        fee: 3000,
        // indexer omits "salt" when it is 0 (canonical encoding)
        signature: { pqsig: { 'public-key': b64(keyA.publicKey), scheme: 'f1', signature: 'AAAA', ...(addrA.salt ? { salt: addrA.salt } : {}) } },
      },
    };
    const t = normalizeIndexerTransaction(body);
    expect(t).toEqual(baseTx);
    expect(verifyAttestation(FILE, receipt, t).valid).toBe(true);
  });

  it('classifies Ed25519 and refuses unconfirmed transactions', () => {
    const t = { transaction: { ...{ id: TXID, 'tx-type': 'pay', sender: 'S', 'confirmed-round': 5 }, signature: { sig: 'AAAA' } } };
    expect(normalizeIndexerTransaction(t).signature).toEqual({ kind: 'ed25519' });
    expect(() => normalizeIndexerTransaction({ transaction: { id: TXID } })).toThrow(/confirmed/);
  });
});
