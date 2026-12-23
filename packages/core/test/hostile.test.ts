import { falcon1024 } from '@algorandfoundation/falcon-wasm';
import { decode, encode } from '@msgpack/msgpack';
import algosdk from 'algosdk';
import { describe, expect, it } from 'vitest';
import {
  NETWORKS,
  UnavailableError,
  buildReceipts,
  confirmIdentity,
  encodeIdentityNote,
  encodeLogNote,
  encodeRevocationNote,
  parseIdentity,
  logRoots,
  prepareAttestation,
  utf8,
  verifyLogOnline,
  verifyOnline,
  type LogChain,
} from '../src/index.js';

/** Servers that are incomplete, wrong or hostile. Nothing here may end in a clean VALID. */
const GH = algosdk.base64ToBytes(NETWORKS.testnet.genesisHash);
const key = falcon1024.generateKey(new Uint8Array(32).fill(9));
const ADDR = algosdk.addressFromPQKey(algosdk.FALCON_1024_SCHEME, key.publicKey).address.toString();
const FILE = utf8('hostile\n');

class Chain {
  blocks = new Map<number, Uint8Array>();
  txs: { id: string; round: number; note: Uint8Array }[] = [];
  requests = 0;
  /** What the indexer leaves out of its lists. */
  hidden = new Set<string>();
  async add(note: Uint8Array, round: number, opts: { badSignature?: boolean } = {}) {
    const signer = algosdk.addressWithSignersFromRawFalcon1024Signer({ falcon1024PublicKey: key.publicKey, falcon1024Signer: async (b) => falcon1024.signCompressed(key.privateKey, b) });
    const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: ADDR, receiver: ADDR, amount: 0, note,
      suggestedParams: { fee: 3000, flatFee: true, minFee: 1000, firstValid: round - 5, lastValid: round + 500, genesisID: 'testnet-v1.0', genesisHash: GH },
    });
    const [blob] = await signer.txnSigner([txn], [0]);
    const stib = decode(blob!, { useBigInt64: true }) as Record<string, any>;
    delete stib.txn.gen;
    delete stib.txn.gh;
    stib.hgi = true;
    if (opts.badSignature) stib.pqsig.sig[100] ^= 1;
    this.blocks.set(round, encode({ block: { gen: 'testnet-v1.0', gh: GH, rnd: BigInt(round), ts: 1_796_000_000n, txns: [stib] } }, { sortKeys: true, useBigInt64: true }));
    this.txs.push({ id: txn.txID(), round, note });
    return txn.txID();
  }
  fetch = (async (input: string | URL) => {
    this.requests++;
    const url = new URL(String(input));
    const block = /\/v2\/blocks\/(\d+)$/.exec(url.pathname);
    if (block) {
      const b = this.blocks.get(Number(block[1]));
      return b ? new Response(b as unknown as BodyInit) : new Response('', { status: 404 });
    }
    const one = /\/v2\/transactions\/(\w+)$/.exec(url.pathname);
    if (one) {
      const t = this.txs.find((x) => x.id === one[1]);
      return t
        ? Response.json({ transaction: { id: t.id, 'confirmed-round': t.round, 'genesis-hash': NETWORKS.testnet.genesisHash, 'tx-type': 'pay', sender: ADDR, signature: {} } })
        : new Response('', { status: 404 });
    }
    const prefix = algosdk.base64ToBytes(url.searchParams.get('note-prefix') ?? '');
    const hits = this.txs.filter((t) => !this.hidden.has(t.id) && prefix.every((b, i) => t.note[i] === b));
    return Response.json({ 'current-round': 1_000_000, transactions: hits.map((t) => ({ id: t.id, sender: ADDR, 'confirmed-round': t.round })) });
  }) as typeof fetch;
  sources() {
    return { network: 'testnet' as const, algodUrls: ['http://algod'], indexerUrls: ['http://idx'], fetch: this.fetch };
  }
  async attest(round: number) {
    const prep = prepareAttestation([{ name: 'f', bytes: FILE }]);
    return buildReceipts(prep, { network: 'testnet', txid: await this.add(prep.note, round), round, signer: ADDR })[0]!;
  }
}

describe('a node without the old blocks', () => {
  it('a revocation that cannot be read is not ignored', async () => {
    const chain = new Chain();
    await chain.add(encodeRevocationNote(100), 150);
    const receipt = await chain.attest(200);
    chain.blocks.delete(150); // the indexer lists it, but this node no longer has its block
    await expect(verifyOnline(FILE, receipt, { sources: chain.sources(), identity: false })).rejects.toThrow(UnavailableError);
  });
  it('a genuine signature is "could not check", not INVALID', async () => {
    const chain = new Chain();
    const receipt = await chain.attest(200);
    chain.blocks.delete(200);
    await expect(verifyOnline(FILE, receipt, { sources: chain.sources(), identity: false })).rejects.toThrow(/does not have|cannot read/);
  });
  it('a transaction nobody knows is still INVALID', async () => {
    const chain = new Chain();
    const receipt = await chain.attest(200);
    chain.txs.length = 0;
    chain.blocks.clear();
    expect((await verifyOnline(FILE, receipt, { sources: chain.sources(), identity: false })).result.valid).toBe(false);
  });
  it('a block that is not the one asked for is refused', async () => {
    const chain = new Chain();
    const receipt = await chain.attest(200);
    chain.blocks.set(150, chain.blocks.get(200)!);
    await expect(verifyOnline(FILE, { ...receipt, round: 150 }, { sources: chain.sources(), identity: false })).rejects.toThrow(/different block/);
  });
});

describe('a signer who wants to stall whoever verifies', () => {
  it('many declared identities do not mean many requests', async () => {
    const chain = new Chain();
    for (let i = 0; i < 40; i++) await chain.add(encodeIdentityNote('link', `web:site${i}.example.org`), 10 + i);
    const receipt = await chain.attest(200);
    let asked = 0;
    const v = await verifyOnline(FILE, receipt, { sources: chain.sources(), identity: { fetch: (async () => (asked++, Response.json({ addresses: [ADDR] }))) as typeof fetch } });
    expect(v.result.valid).toBe(true);
    expect(asked).toBeLessThanOrEqual(10);
    expect(v.identities).toHaveLength(40); // none is hidden
    expect(v.identities.filter((i) => i.confirmation.status === 'unavailable').length).toBeGreaterThanOrEqual(30);
  });

  it('an endless answer from a declared website is cut off', async () => {
    let sent = 0;
    const endless = (async () =>
      new Response(new ReadableStream({ pull(c) { sent += 65536; if (sent > 200 * 1024 * 1024) c.close(); else c.enqueue(new Uint8Array(65536).fill(32)); } }))) as typeof fetch;
    const r = await confirmIdentity(parseIdentity('web:evil.example.org'), ADDR, { fetch: endless });
    expect(r.status).toBe('unavailable');
    expect(sent).toBeLessThan(4 * 1024 * 1024);
  });
});

describe('identities', () => {
  it('a declaration whose signature does not verify is ignored', async () => {
    const chain = new Chain();
    await chain.add(encodeIdentityNote('link', 'dns:good.example.org'), 10);
    await chain.add(encodeIdentityNote('link', 'dns:forged.example.org'), 11, { badSignature: true });
    const receipt = await chain.attest(200);
    const v = await verifyOnline(FILE, receipt, { sources: chain.sources(), identity: { resolveTxt: async () => [[`stele-address=${ADDR}`]] } });
    expect(v.identities.map((i) => i.ref.id)).toEqual(['dns:good.example.org']);
  });
  it('a TXT record must be exactly the declaration, not just mention the address', async () => {
    const ask = (...records: string[][]) => confirmIdentity(parseIdentity('dns:example.org'), ADDR, { resolveTxt: async () => records });
    expect((await ask(['v=spf1 -all'], [`stele-address=${ADDR.slice(0, 20)}`, ADDR.slice(20)])).status).toBe('confirmed');
    for (const text of [ADDR, `not-stele-address=${ADDR}`, `stele-address=${ADDR}, revoked`, `stele-address=${'A'.repeat(58)} not ${ADDR}`]) {
      expect((await ask([text])).status, text).toBe('not-confirmed');
    }
  });
});

describe('logs', () => {
  const id = new Uint8Array(32).fill(3);
  const hash = new Uint8Array(64).fill(4);
  /** A log whose anchors are published at these rounds, each note changed at will. */
  async function log(chain: Chain, rounds: number[], change: (n: { log: Uint8Array; root: Uint8Array; seq: number }) => object = () => ({})): Promise<LogChain> {
    const l: LogChain = {
      v: 1, network: 'testnet', signer: ADDR, id, file: { name: 'x' },
      anchors: rounds.map((round, i) => ({ seq: i + 1, txid: '', round, size: i + 1, hash, salt: new Uint8Array(32).fill(i) })),
    };
    const roots = logRoots(l);
    for (const [i, a] of l.anchors.entries()) {
      const note = { log: id, root: roots[i]!, seq: a.seq };
      a.txid = await chain.add(encodeLogNote({ ...note, ...change(note) }), a.round);
    }
    return l;
  }
  const check = (chain: Chain, l: LogChain) => verifyLogOnline(l, { sources: chain.sources(), identity: false });

  it('is accepted when all is well', async () => {
    const chain = new Chain();
    const v = await check(chain, await log(chain, [100, 200]));
    expect(v.anchors.map((a) => a.problem)).toEqual([undefined, undefined]);
    expect([...v.newer, ...v.conflicts]).toEqual([]);
  });
  it('the number and the log named on-chain count, even if the root is right', async () => {
    let chain = new Chain();
    expect((await check(chain, await log(chain, [100], () => ({ seq: 5 })))).anchors[0]!.problem).toMatch(/is anchor 5, not 1/);
    chain = new Chain();
    expect((await check(chain, await log(chain, [100], () => ({ log: new Uint8Array(32).fill(9) })))).anchors[0]!.problem).toMatch(/different log/);
  });
  it('anchors cannot be older than the ones before them', async () => {
    const chain = new Chain();
    expect((await check(chain, await log(chain, [300, 200]))).anchors[1]!.problem).toMatch(/confirmed before/);
  });
  it('an indexer that leaves out an anchor that is on-chain is not trusted about the others', async () => {
    const chain = new Chain();
    const l = await log(chain, [100, 200]);
    chain.hidden.add(l.anchors[0]!.txid);
    await expect(check(chain, l)).rejects.toThrow(/does not list anchor 1/);
  });
});
