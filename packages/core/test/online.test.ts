import { falcon1024 } from '@algorandfoundation/falcon-wasm';
import { decode, encode } from '@msgpack/msgpack';
import algosdk from 'algosdk';
import { describe, expect, it } from 'vitest';
import {
  NETWORKS,
  UnavailableError,
  buildReceipts,
  encodeIdentityNote,
  encodeRevocationNote,
  prepareAttestation,
  utf8,
  verifyOnline,
  type IdentityCheckEnv,
} from '../src/index.js';

const GH = algosdk.base64ToBytes(NETWORKS.testnet.genesisHash);
const key = falcon1024.generateKey(new Uint8Array(32).fill(5));
const ADDR = algosdk.addressFromPQKey(algosdk.FALCON_1024_SCHEME, key.publicKey).address.toString();
const ORCID = 'orcid:0000-0002-1825-0097';
const FILE = utf8('online verification\n');

/** A tiny Algorand: one transaction per block, served by a fake algod and indexer. */
class FakeChain {
  readonly blocks = new Map<number, Uint8Array>();
  readonly txs: { id: string; round: number; sender: string; note: Uint8Array }[] = [];
  /** Optional replacement blocks served by a second, lying node. */
  readonly forged = new Map<number, Uint8Array>();

  async add(note: Uint8Array, round: number): Promise<string> {
    const signer = algosdk.addressWithSignersFromRawFalcon1024Signer({
      falcon1024PublicKey: key.publicKey,
      falcon1024Signer: async (b) => falcon1024.signCompressed(key.privateKey, b),
    });
    const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: ADDR,
      receiver: ADDR,
      amount: 0,
      note,
      suggestedParams: { fee: 3000, flatFee: true, minFee: 1000, firstValid: round - 5, lastValid: round + 500, genesisID: 'testnet-v1.0', genesisHash: GH },
    });
    const [blob] = await signer.txnSigner([txn], [0]);
    const stib = decode(blob!, { useBigInt64: true }) as Record<string, any>;
    delete stib.txn.gen;
    delete stib.txn.gh;
    stib.hgi = true;
    this.blocks.set(round, encode({ block: { gen: 'testnet-v1.0', gh: GH, rnd: BigInt(round), ts: BigInt(1_796_000_000 + round), txns: [stib] } }, { sortKeys: true, useBigInt64: true }));
    this.txs.push({ id: txn.txID(), round, sender: ADDR, note });
    return txn.txID();
  }

  fetchFor(node: 'honest' | 'liar' = 'honest'): typeof fetch {
    return (async (input: string | URL) => {
      const url = new URL(String(input));
      const block = /^\/v2\/blocks\/(\d+)$/.exec(url.pathname);
      if (block) {
        const r = Number(block[1]);
        const body = node === 'liar' && this.forged.has(r) ? this.forged.get(r) : this.blocks.get(r);
        return body ? new Response(body as unknown as BodyInit, { status: 200 }) : new Response('', { status: 404 });
      }
      const tx = /^\/v2\/transactions\/(\w+)$/.exec(url.pathname);
      if (tx) {
        const t = this.txs.find((x) => x.id === tx[1]);
        if (!t) return new Response('', { status: 404 });
        return Response.json({
          transaction: { id: t.id, 'confirmed-round': t.round, 'genesis-hash': NETWORKS.testnet.genesisHash, 'tx-type': 'pay', sender: t.sender, signature: {} },
        });
      }
      const acct = /^\/v2\/accounts\/(\w+)\/transactions$/.exec(url.pathname);
      if (acct) {
        const prefix = algosdk.base64ToBytes(url.searchParams.get('note-prefix') ?? '');
        const hits = this.txs.filter(
          (t) => t.sender === acct[1] && t.note.length >= prefix.length && prefix.every((b, i) => t.note[i] === b),
        );
        return Response.json({ 'current-round': 1_000_000, transactions: hits.map((t) => ({ id: t.id, sender: t.sender, 'confirmed-round': t.round })) });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;
  }
}

const orcidListing = (listed: boolean): IdentityCheckEnv => ({
  fetch: (async () =>
    Response.json({
      'researcher-urls': {
        'researcher-url': listed
          ? [{ 'url-name': 'Stele signing address', url: { value: `https://lora.algokit.io/testnet/account/${ADDR}` }, 'created-date': { value: 1_700_000_000_000 } }]
          : [],
      },
    })) as typeof fetch,
});

async function attest(chain: FakeChain, round: number) {
  const prep = prepareAttestation([{ name: 'f.txt', bytes: FILE }]);
  const txid = await chain.add(prep.note, round);
  return buildReceipts(prep, { network: 'testnet', txid, round, signer: ADDR })[0]!;
}
const sources = (chain: FakeChain, extra: Partial<{ algodUrls: string[]; fetch: typeof fetch }> = {}) => ({
  network: 'testnet' as const,
  algodUrls: ['http://algod'],
  indexerUrls: ['http://idx'],
  fetch: chain.fetchFor(),
  ...extra,
});

describe('verifyOnline', () => {
  it('VALID, with an identity confirmed in both directions', async () => {
    const chain = new FakeChain();
    await chain.add(encodeIdentityNote('link', ORCID), 100);
    const receipt = await attest(chain, 200);
    const v = await verifyOnline(FILE, receipt, { sources: sources(chain), identity: orcidListing(true) });
    expect(v.result).toMatchObject({ valid: true, signer: ADDR, round: 200, signatureVerifiedLocally: true });
    expect(v.revocationCheck).toBe('checked');
    expect(v.identityCheck).toBe('checked');
    expect(v.identities).toHaveLength(1);
    expect(v.identities[0]).toMatchObject({ round: 100, ref: { id: ORCID }, confirmation: { status: 'confirmed' } });
  });

  it('a one-sided claim is reported as NOT confirmed', async () => {
    const chain = new FakeChain();
    await chain.add(encodeIdentityNote('link', ORCID), 100);
    const receipt = await attest(chain, 200);
    const v = await verifyOnline(FILE, receipt, { sources: sources(chain), identity: orcidListing(false) });
    expect(v.result.valid).toBe(true);
    expect(v.identities[0]!.confirmation.status).toBe('not-confirmed');
  });

  it('unlink withdraws an identity; the latest declaration wins', async () => {
    const chain = new FakeChain();
    await chain.add(encodeIdentityNote('link', ORCID), 100);
    await chain.add(encodeIdentityNote('unlink', ORCID), 150);
    const receipt = await attest(chain, 200);
    const v = await verifyOnline(FILE, receipt, { sources: sources(chain), identity: orcidListing(true) });
    expect(v.identities).toEqual([]);
  });

  it('after a revocation, later attestations are REVOKED and later identity declarations are ignored', async () => {
    const chain = new FakeChain();
    await chain.add(encodeIdentityNote('link', 'dns:victim.example.org'), 100);
    await chain.add(encodeRevocationNote(300), 400);
    await chain.add(encodeIdentityNote('link', 'dns:thief.example.org'), 500); // made with the stolen key
    const receipt = await attest(chain, 600);
    const env: IdentityCheckEnv = { resolveTxt: async () => [[`stele-address=${ADDR}`]] };
    const v = await verifyOnline(FILE, receipt, { sources: sources(chain), identity: env });
    expect(v.result.valid).toBe(true);
    expect(v.revokedBy.map((r) => r.revokeAfter)).toEqual([300]);
    expect(v.identities.map((i) => i.ref.id)).toEqual(['dns:victim.example.org']);
  });

  it('an attestation from before the revoked round stays VALID', async () => {
    const chain = new FakeChain();
    const receipt = await attest(chain, 200);
    await chain.add(encodeRevocationNote(300), 400);
    const v = await verifyOnline(FILE, receipt, { sources: sources(chain), identity: false });
    expect(v.revokedBy).toEqual([]);
    expect(v.identityCheck).toBe('skipped');
  });

  it('refuses to answer when two nodes serve different blocks', async () => {
    const chain = new FakeChain();
    const receipt = await attest(chain, 200);
    // the second node serves a different (but well-formed) block for the same round
    const other = new FakeChain();
    await other.add(prepareAttestation([{ name: 'x', bytes: utf8('x') }]).note, 200);
    chain.forged.set(200, other.blocks.get(200)!);
    const honest = chain.fetchFor('honest');
    const liar = chain.fetchFor('liar');
    const twoNodes = (async (input: string | URL, init?: RequestInit) =>
      String(input).startsWith('http://algod-b') ? liar(input, init) : honest(input, init)) as typeof fetch;
    await expect(
      verifyOnline(FILE, receipt, { sources: sources(chain, { algodUrls: ['http://algod', 'http://algod-b'], fetch: twoNodes }), identity: false }),
    ).rejects.toThrow(UnavailableError);
  });

  it('identity lookups are informational: a failure is reported, the result stands', async () => {
    const chain = new FakeChain();
    const receipt = await attest(chain, 200);
    const base = chain.fetchFor();
    const flaky = (async (input: string | URL, init?: RequestInit) =>
      String(input).includes('/accounts/') ? new Response('', { status: 500 }) : base(input, init)) as typeof fetch;
    const v = await verifyOnline(FILE, receipt, { sources: sources(chain, { fetch: flaky }), skipRevocationCheck: true, identity: orcidListing(true) });
    expect(v.result.valid).toBe(true);
    expect(v.revocationCheck).toBe('skipped');
    expect(v.identityCheck).toBe('unavailable');
  });

  it('refuses a receipt for another network', async () => {
    const chain = new FakeChain();
    const receipt = await attest(chain, 200);
    await expect(verifyOnline(FILE, receipt, { sources: { ...sources(chain), network: 'mainnet' } })).rejects.toThrow(/receipt is for testnet/);
  });

  it('finds the transaction through the indexer when the receipt round is wrong', async () => {
    const chain = new FakeChain();
    const receipt = await attest(chain, 200);
    const v = await verifyOnline(FILE, { ...receipt, round: 0 }, { sources: sources(chain), identity: false });
    expect(v.result).toMatchObject({ valid: true, round: 200 });
  });
});
