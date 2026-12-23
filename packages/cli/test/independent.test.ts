import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LogError, ReceiptError, UnavailableError, fingerprint, logRoots, parseLogChain, parseReceipt, verifyLogOnline, verifyOnline } from '@stele/core';
// @ts-expect-error plain JavaScript on purpose: it shares nothing with this code
import { chain, verifyLog, verifyReceipt } from '../../../test-vectors/verify.mjs';
import { createKeyFile } from '../src/keystore.js';
import { FakeNode } from './fake-node.js';

/**
 * Two verifiers written separately, one of them from the README alone, must
 * give the same answer, also to thousands of proofs damaged at random. The
 * random numbers are always the same, so a failure can be repeated.
 */
const PASS = 'independent test passphrase';
const node = new FakeNode();
const dir = mkdtempSync(join(tmpdir(), 'stele-independent-'));
const key = join(dir, 'key.json');
const batch = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'].map((n) => join(dir, n));
const logged = join(dir, 'log.csv');
const address = createKeyFile(key, PASS);

beforeAll(async () => {
  process.env.STELE_PASSPHRASE = PASS;
  await node.start();
  batch.forEach((f, i) => writeFileSync(f, `file ${i}`));
  expect((await node.stele(key, 'sign', ...batch, '--tag', 'five')).code).toBe(0);
  for (const line of ['one\n', 'two\n', 'three\n']) {
    appendFileSync(logged, line);
    expect((await node.stele(key, 'log', logged)).code).toBe(0);
  }
});
afterAll(() => {
  delete process.env.STELE_PASSPHRASE;
  node.stop();
  rmSync(dir, { recursive: true, force: true });
});

type Verdict = 'valid' | 'not valid' | 'not checked';
const net = () => chain({ network: 'testnet', algod: node.url, indexer: node.url });
const sources = () => ({ network: 'testnet' as const, algodUrls: [node.url], indexerUrls: [node.url] });

async function theirs(run: () => Promise<{ revoked: boolean }>): Promise<Verdict> {
  try {
    return (await run()).revoked ? 'not valid' : 'valid';
  } catch (e) {
    return (e as Error).constructor.name === 'Invalid' ? 'not valid' : 'not checked';
  }
}
/** Ours; any error that is not one of its own is a crash, and fails the test. */
async function ours(run: () => Promise<boolean>): Promise<Verdict> {
  try {
    return (await run()) ? 'valid' : 'not valid';
  } catch (e) {
    if (e instanceof ReceiptError || e instanceof LogError) return 'not valid';
    if (e instanceof UnavailableError || /not a valid msgpack block/.test((e as Error).message)) return 'not checked';
    throw e;
  }
}
const oursReceipt = (file: Uint8Array, text: string) =>
  ours(async () => {
    const v = await verifyOnline(file, parseReceipt(text), { sources: sources(), identity: false });
    return v.result.valid && v.revokedBy.length === 0;
  });
const oursLog = (file: Uint8Array, text: string) =>
  ours(async () => {
    const l = parseLogChain(text);
    if (l.anchors.some((a) => a.size > file.length || !Buffer.from(fingerprint(file.subarray(0, a.size))).equals(a.hash))) return false;
    const v = await verifyLogOnline(l, { sources: sources(), identity: false });
    return !v.anchors.some((a) => a.problem || a.revoked) && v.newer.length === 0 && v.conflicts.length === 0;
  });

/** mulberry32: small, and the same everywhere. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Change one random value somewhere inside a JSON document. */
function damage(doc: any, rnd: () => number): void {
  const spots: [any, string | number][] = [];
  const walk = (o: any) => {
    for (const k of Object.keys(o)) {
      spots.push([o, k]);
      if (o[k] && typeof o[k] === 'object') walk(o[k]);
    }
  };
  walk(doc);
  const [o, k] = spots[Math.floor(rnd() * spots.length)]!;
  const v = o[k];
  const odd = [null, -1, 0, 1, 2 ** 53, 1.5, '', 'toString', [], {}, true, '0'.repeat(128), 'A'.repeat(58)];
  const pick = rnd();
  if (typeof v === 'string' && v && pick < 0.6) {
    const i = Math.floor(rnd() * v.length);
    o[k] = v.slice(0, i) + '0123456789abcdefABCDEFGHIJ'[Math.floor(rnd() * 26)] + v.slice(i + 1);
  } else if (typeof v === 'number' && pick < 0.6) o[k] = v + Math.floor(rnd() * 5) - 2;
  else if (pick < 0.7) delete o[k];
  else if (Array.isArray(v) && pick < 0.85) v.length && (rnd() < 0.5 ? v.pop() : v.push(v[0]));
  else o[k] = odd[Math.floor(rnd() * odd.length)];
}

describe('untouched proofs', () => {
  it('both accept every file of a batch, and the log', async () => {
    for (const f of batch) {
      const text = readFileSync(f + '.stele.json', 'utf8');
      const bytes = new Uint8Array(readFileSync(f));
      expect(await theirs(() => verifyReceipt(Buffer.from(bytes), JSON.parse(text), net()))).toBe('valid');
      expect(await oursReceipt(bytes, text)).toBe('valid');
    }
    const text = readFileSync(logged + '.stele-log.json', 'utf8');
    const bytes = readFileSync(logged);
    expect(await verifyLog(bytes, JSON.parse(text), net())).toMatchObject({ signer: address, anchors: 3, revoked: false });
    expect(await oursLog(new Uint8Array(bytes), text)).toBe('valid');
    expect(logRoots(parseLogChain(text))).toHaveLength(3);
  });
});

describe('damaged proofs', () => {
  it('receipts: never valid for one and not for the other', async () => {
    const rnd = random(1);
    const seen = { valid: 0, 'not valid': 0, 'not checked': 0 };
    for (let i = 0; i < 1500; i++) {
      const f = batch[i % batch.length]!;
      const doc = JSON.parse(readFileSync(f + '.stele.json', 'utf8'));
      const before = JSON.stringify(doc);
      damage(doc, rnd);
      const bytes = new Uint8Array(readFileSync(f));
      const mine = await oursReceipt(bytes, JSON.stringify(doc));
      seen[mine]++;
      if (mine === 'valid') {
        // Only what is documented as not covered may differ.
        const loose = (o: any) => JSON.stringify({ ...o, round: 0, file: { hash: String(o.file.hash).toLowerCase() }, salt: String(o.salt).toLowerCase(), merkle: JSON.stringify(o.merkle).toLowerCase() });
        expect(loose(doc), JSON.stringify(doc)).toBe(loose(JSON.parse(before)));
      }
      // The reference one does not look the round up when the receipt has a wrong one.
      if (doc.round === JSON.parse(before).round) {
        const other = await theirs(() => verifyReceipt(Buffer.from(bytes), doc, net()));
        if (mine === 'valid') expect(other, JSON.stringify(doc)).toBe('valid');
      }
    }
    expect(seen['not valid']).toBeGreaterThan(900);
  });

  it('log files: the same', async () => {
    const rnd = random(2);
    const text = readFileSync(logged + '.stele-log.json', 'utf8');
    const bytes = readFileSync(logged);
    let refused = 0;
    for (let i = 0; i < 600; i++) {
      const doc = JSON.parse(text);
      damage(doc, rnd);
      const mine = await oursLog(new Uint8Array(bytes), JSON.stringify(doc));
      if (mine !== 'valid') refused++;
      else {
        const loose = (o: any) => JSON.stringify({ ...o, file: 0, anchors: o.anchors.map((a: any) => ({ ...a, round: 0 })) });
        expect(loose(doc)).toBe(loose(JSON.parse(text)));
      }
    }
    expect(refused).toBeGreaterThan(400);
  });

  it('files: any change of any byte of what was anchored is found', async () => {
    const text = readFileSync(logged + '.stele-log.json', 'utf8');
    const bytes = new Uint8Array(readFileSync(logged));
    for (let i = 0; i < bytes.length; i++) {
      const copy = bytes.slice();
      copy[i]! ^= 1;
      expect(await oursLog(copy, text)).toBe('not valid');
    }
  });

  it('blocks: a damaged one never says something else and is still valid', async () => {
    const rnd = random(3);
    const f = batch[2]!;
    const text = readFileSync(f + '.stele.json', 'utf8');
    const receipt = parseReceipt(text);
    const tx = node.txs.find((t) => t.txid === receipt.txid)!;
    const good = tx.block;
    const bytes = new Uint8Array(readFileSync(f));
    const counts = { valid: 0, 'not valid': 0, 'not checked': 0 };
    try {
      for (let i = 0; i < 1500; i++) {
        const bad = good.slice();
        for (let n = rnd() < 0.7 ? 1 : 4; n > 0; n--) bad[Math.floor(rnd() * bad.length)] = Math.floor(rnd() * 256);
        tx.block = bad;
        const mine = await ours(async () => {
          const v = await verifyOnline(bytes, receipt, { sources: sources(), identity: false });
          if (!v.result.valid) return false;
          expect(v.result).toMatchObject({ signer: address, txid: receipt.txid, n: 5, tag: 'five', round: receipt.round });
          return true;
        });
        counts[mine]++;
        const other = await theirs(() => verifyReceipt(Buffer.from(bytes), JSON.parse(text), net()));
        if (mine === 'valid') expect(other).toBe('valid');
      }
    } finally {
      tx.block = good;
    }
    // Most of a block is the public key and the signature.
    expect(counts.valid).toBeLessThan(150);
  });
});
