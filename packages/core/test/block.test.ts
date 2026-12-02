import { falcon1024 } from '@algorandfoundation/falcon-wasm';
import { decode, encode } from '@msgpack/msgpack';
import algosdk from 'algosdk';
import { describe, expect, it } from 'vitest';
import {
  NETWORKS,
  buildReceipts,
  findTransactionInBlock,
  prepareAttestation,
  utf8,
  verifyAttestation,
} from '../src/index.js';

// Test-only Falcon keys from fixed seeds (never fund these).
const key = falcon1024.generateKey(new Uint8Array(32).fill(3));
const other = falcon1024.generateKey(new Uint8Array(32).fill(4));
const GH = algosdk.base64ToBytes(NETWORKS.testnet.genesisHash);
const FILE = utf8('block-level verification\n');
const ROUND = 4242;
const TS = 1_796_000_000;

async function signedAttestation(opts: { sender?: string; signWith?: typeof key } = {}) {
  const signWith = opts.signWith ?? key;
  const signer = algosdk.addressWithSignersFromRawFalcon1024Signer(
    { falcon1024PublicKey: signWith.publicKey, falcon1024Signer: async (b) => falcon1024.signCompressed(signWith.privateKey, b) },
    opts.sender ? algosdk.Address.fromString(opts.sender) : undefined,
  );
  const falconAddress = algosdk.addressFromPQKey(algosdk.FALCON_1024_SCHEME, signWith.publicKey).address.toString();
  const sender = opts.sender ?? falconAddress;
  const prepared = prepareAttestation([{ name: 'b.txt', bytes: FILE }]);
  const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender,
    receiver: sender,
    amount: 0,
    note: prepared.note,
    suggestedParams: { fee: 3000, flatFee: true, minFee: 1000, firstValid: 4000, lastValid: 5000, genesisID: 'testnet-v1.0', genesisHash: GH },
  });
  const [blob] = await signer.txnSigner([txn], [0]);
  return { txn, blob: blob!, prepared, sender, falconAddress };
}

/** Build a block the way algod serves it: genesis fields stripped from each txn, flags set. */
function makeBlock(signedTxnBlobs: Uint8Array[], mutate?: (stib: Record<string, any>) => void): Uint8Array {
  const txns = signedTxnBlobs.map((b) => {
    const stib = decode(b, { useBigInt64: true }) as Record<string, any>;
    const gen = stib.txn.gen;
    delete stib.txn.gen;
    delete stib.txn.gh;
    if (gen) stib.hgi = true;
    mutate?.(stib);
    return stib;
  });
  return encode(
    { block: { gen: 'testnet-v1.0', gh: GH, rnd: BigInt(ROUND), ts: BigInt(TS), txns } },
    { sortKeys: true, useBigInt64: true },
  );
}

describe('findTransactionInBlock', () => {
  it('finds the txn by recomputed txid and verifies the Falcon signature locally', async () => {
    const decoy = await signedAttestation();
    const a = await signedAttestation();
    const found = findTransactionInBlock(makeBlock([decoy.blob, a.blob]), a.txn.txID());
    expect(found).toBeDefined();
    const tx = found!.tx;
    expect(tx).toMatchObject({
      id: a.txn.txID(),
      genesisId: 'testnet-v1.0',
      genesisHash: NETWORKS.testnet.genesisHash,
      type: 'pay',
      sender: a.sender,
      receiver: a.sender,
      amount: 0n,
      confirmedRound: ROUND,
      roundTime: TS,
    });
    expect(tx.signature).toMatchObject({ kind: 'pq', scheme: 'f1', verified: true });

    const receipt = buildReceipts(a.prepared, { network: 'testnet', txid: tx.id, round: ROUND, signer: a.sender })[0]!;
    const r = verifyAttestation(FILE, receipt, tx, { requireLocalSignatureCheck: true });
    expect(r).toMatchObject({ valid: true, signatureVerifiedLocally: true, round: ROUND });
  });

  it('returns undefined when the txid is not in the block', async () => {
    const a = await signedAttestation();
    expect(findTransactionInBlock(makeBlock([a.blob]), 'A'.repeat(52))).toBeUndefined();
  });

  it('rejects a tampered Falcon signature', async () => {
    const a = await signedAttestation();
    const block = makeBlock([a.blob], (stib) => {
      stib.pqsig.sig = Uint8Array.from(stib.pqsig.sig);
      stib.pqsig.sig[40] ^= 1;
    });
    const tx = findTransactionInBlock(block, a.txn.txID())!.tx;
    expect(tx.signature).toMatchObject({ kind: 'pq', verified: false });
    const receipt = buildReceipts(a.prepared, { network: 'testnet', txid: tx.id, round: ROUND, signer: a.sender })[0]!;
    const r = verifyAttestation(FILE, receipt, tx);
    expect(r.valid ? 'VALID' : r.reason).toMatch(/does not verify/);
  });

  it('rejects a valid signature by a key that is not the account authoriser', async () => {
    const a = await signedAttestation();
    const imposter = await signedAttestation({ sender: a.sender, signWith: other }); // signed by another Falcon key
    const tx = findTransactionInBlock(makeBlock([imposter.blob]), imposter.txn.txID())!.tx;
    expect(tx.signature).toMatchObject({ verified: true }); // the maths is fine…
    const receipt = buildReceipts(imposter.prepared, { network: 'testnet', txid: tx.id, round: ROUND, signer: a.sender })[0]!;
    const r = verifyAttestation(FILE, receipt, { ...tx, authAddr: undefined });
    expect(r.valid ? 'VALID' : r.reason).toMatch(/does not belong/); // …but it is the wrong key
  });

  it('reports a rekeyed account via sgnr', async () => {
    const oldAccount = algosdk.generateAccount().addr.toString();
    const a = await signedAttestation({ sender: oldAccount });
    const tx = findTransactionInBlock(makeBlock([a.blob]), a.txn.txID())!.tx;
    expect(tx.authAddr).toBe(a.falconAddress);
    const receipt = buildReceipts(a.prepared, { network: 'testnet', txid: tx.id, round: ROUND, signer: oldAccount })[0]!;
    expect(verifyAttestation(FILE, receipt, tx, { requireLocalSignatureCheck: true })).toMatchObject({
      valid: true,
      authorizer: a.falconAddress,
    });
  });

  it('same block bytes give the same evidence; a different block does not', async () => {
    const a = await signedAttestation();
    const b1 = findTransactionInBlock(makeBlock([a.blob]), a.txn.txID())!;
    const b2 = findTransactionInBlock(makeBlock([a.blob]), a.txn.txID())!;
    expect(b1.evidence).toEqual(b2.evidence);
    const changed = encode({ block: { gen: 'testnet-v1.0', gh: GH, rnd: BigInt(ROUND), ts: BigInt(TS + 1), txns: (decode(makeBlock([a.blob]), { useBigInt64: true }) as any).block.txns } }, { sortKeys: true, useBigInt64: true });
    expect(findTransactionInBlock(changed, a.txn.txID())!.evidence).not.toEqual(b1.evidence);
  });

  it('requireLocalSignatureCheck refuses data without a local check (e.g. indexer-only)', async () => {
    const a = await signedAttestation();
    const tx = findTransactionInBlock(makeBlock([a.blob]), a.txn.txID())!.tx;
    const unchecked = { ...tx, signature: { ...(tx.signature as any), verified: undefined } };
    const receipt = buildReceipts(a.prepared, { network: 'testnet', txid: tx.id, round: ROUND, signer: a.sender })[0]!;
    const r = verifyAttestation(FILE, receipt, unchecked, { requireLocalSignatureCheck: true });
    expect(r.valid ? 'VALID' : r.reason).toMatch(/could not be checked locally/);
    expect(verifyAttestation(FILE, receipt, unchecked)).toMatchObject({ valid: true, signatureVerifiedLocally: false });
  });
});
