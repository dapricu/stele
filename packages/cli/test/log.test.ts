import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fingerprint, parseLogChain, serializeLogChain } from '@stele/core';
import { createKeyFile } from '../src/keystore.js';
import { hashPrefixes, parseEvery } from '../src/logfile.js';
import { FakeNode } from './fake-node.js';

const PASS = 'log test passphrase';
const node = new FakeNode();
const keys = mkdtempSync(join(tmpdir(), 'stele-v05-key-'));
const shop = join(keys, 'shop.json');
const ana = join(keys, 'ana.json');
const shopAddress = createKeyFile(shop, PASS);
const anaAddress = createKeyFile(ana, PASS);
beforeAll(() => node.start());
afterAll(() => {
  node.stop();
  rmSync(keys, { recursive: true, force: true });
});

let dir: string;
let sales: string;
beforeEach(() => {
  process.env.STELE_PASSPHRASE = PASS;
  node.next = 'ok';
  dir = mkdtempSync(join(tmpdir(), 'stele-v05-test-'));
  sales = join(dir, 'sales.csv');
  writeFileSync(sales, 'day,total\n1,100\n');
});
afterEach(() => {
  delete process.env.STELE_PASSPHRASE;
  rmSync(dir, { recursive: true, force: true });
});

const asShop = (...argv: string[]) => node.stele(shop, ...argv);
const asAna = (...argv: string[]) => node.stele(ana, ...argv);
const logFile = () => sales + '.stele-log.json';
const verifyJson = async (...argv: string[]) => {
  const r = await asShop('verify', sales, '--json', ...argv);
  return { code: r.code, ...JSON.parse(r.out) };
};
/** Three anchors, two lines each after the header. */
async function threeAnchors() {
  for (const more of ['', '2,200\n3,300\n', '4,400\n5,500\n']) {
    appendFileSync(sales, more);
    const r = await asShop('log', sales);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
  }
}

describe('logs', () => {
  it('anchors a file as it grows, and verifies all of it', async () => {
    await threeAnchors();
    expect(readdirSync(dir).sort()).toEqual(['sales.csv', 'sales.csv.stele-log.json']);
    const r = await asShop('verify', sales);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^VALID {2}/m);
    expect(r.out).toMatch(/3 anchors, 20\d\d-/);
    expect(r.out).toMatch(/longest gap +24 h/);
    expect(r.out).toContain(shopAddress);
    // more lines, not anchored yet: still valid, and says so
    appendFileSync(sales, '6,600\n');
    const later = await asShop('verify', sales);
    expect(later.code).toBe(0);
    expect(later.out).toMatch(/not anchored +6 bytes \(1 line\)/);
  });

  it('signs nothing if nothing was added, unless asked', async () => {
    await threeAnchors();
    const before = node.txs.length;
    expect((await asShop('log', sales)).out).toMatch(/Nothing was added/);
    expect(node.txs.length).toBe(before);
    expect((await asShop('log', sales, '--always')).code).toBe(0);
    expect(node.txs.length).toBe(before + 1);
    expect((await verifyJson()).log.anchors).toHaveLength(4);
  });

  it('finds an edited entry, says where, and refuses to anchor on top of it', async () => {
    await threeAnchors();
    writeFileSync(sales, readFileSync(sales, 'utf8').replace('3,300', '3,999')); // same length
    const r = await asShop('verify', sales);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^CHANGED/m);
    expect(r.out).toMatch(/what anchor 2 signed on .* is different now, around lines 3 to 4/);
    expect(r.out).toMatch(/up to anchor 1\) is unchanged/);
    const before = node.txs.length;
    appendFileSync(sales, '6,600\n');
    const refused = await asShop('log', sales);
    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/nothing was signed/);
    expect(node.txs.length).toBe(before);
  });

  it('finds deleted entries at the end', async () => {
    await threeAnchors();
    writeFileSync(sales, 'day,total\n1,100\n2,200\n3,300\n');
    const r = await asShop('verify', sales);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/the file is shorter than when it was last anchored/);
    expect(r.out).toMatch(/what anchor 3 signed .* is missing from the end/);
  });

  it('an edited file with a log file rewritten to match is INVALID', async () => {
    await threeAnchors();
    writeFileSync(sales, readFileSync(sales, 'utf8').replace('3,300', '3,999'));
    const chain = parseLogChain(readFileSync(logFile(), 'utf8'));
    const bytes = new Uint8Array(readFileSync(sales));
    for (const a of chain.anchors) a.hash = fingerprint(bytes.subarray(0, a.size));
    writeFileSync(logFile(), serializeLogChain(chain));
    const r = await verifyJson();
    expect(r).toMatchObject({ code: 1, valid: false, state: 'INVALID' });
    expect(r.reason).toMatch(/anchor 2 .* does not match what was signed/);
  });

  it('a copy with the last anchors cut off is INCOMPLETE', async () => {
    await threeAnchors();
    const chain = parseLogChain(readFileSync(logFile(), 'utf8'));
    chain.anchors.pop();
    writeFileSync(logFile(), serializeLogChain(chain));
    writeFileSync(sales, 'day,total\n1,100\n2,200\n3,300\n');
    const r = await verifyJson();
    expect(r).toMatchObject({ code: 1, state: 'INCOMPLETE' });
    expect(r.reason).toMatch(/up to number 3/);
    // and it cannot be continued from there
    appendFileSync(sales, 'other,1\n');
    expect((await asShop('log', sales)).err).toMatch(/continued somewhere else/);
  });

  it('two histories under one log are found', async () => {
    expect((await asShop('log', sales)).code).toBe(0);
    const other = join(dir, 'other');
    mkdirSync(other);
    copyFileSync(sales, join(other, 'sales.csv'));
    copyFileSync(logFile(), join(other, 'sales.csv.stele-log.json'));
    appendFileSync(join(other, 'sales.csv'), '2,1\n');
    node.hideNext = true; // the indexer has not seen it when the other copy goes on
    expect((await asShop('log', join(other, 'sales.csv'))).code).toBe(0);
    appendFileSync(sales, '2,200\n');
    expect((await asShop('log', sales)).code).toBe(0);
    node.txs.forEach((t) => (t.hidden = false));
    for (const f of [sales, join(other, 'sales.csv')]) {
      const r = await asShop('verify', f);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/two different versions of anchor 2/);
    }
  });

  it('only its own account can continue a log, and only on its network', async () => {
    expect((await asShop('log', sales)).code).toBe(0);
    appendFileSync(sales, 'x\n');
    expect((await asAna('log', sales)).err).toMatch(/only that account can continue it/);
    expect((await asShop('log', sales, '--network', 'mainnet')).err).toMatch(/this log is on testnet/);
  });

  it('recovers when a transaction is confirmed after giving up on it', async () => {
    node.next = 'late';
    const first = await asShop('log', sales);
    expect(first.code).toBe(2);
    expect(first.err).toMatch(/not confirmed yet.*Run the same command again/);
    expect(existsSync(logFile())).toBe(false);
    const before = node.txs.length;
    const again = await asShop('log', sales);
    expect(again.err).toBe('');
    expect(again.out).toMatch(/Anchor 1 from the previous run was confirmed/);
    expect(node.txs.length).toBe(before); // not anchored twice
    expect((await verifyJson()).code).toBe(0);
  });

  it('waits for a lost transaction to expire before signing another', async () => {
    expect((await asShop('log', sales)).code).toBe(0);
    appendFileSync(sales, '2,200\n');
    node.next = 'lost';
    expect((await asShop('log', sales)).code).toBe(2);
    expect((await asShop('log', sales)).err).toMatch(/may still be confirmed/);
    node.round += 1100;
    const r = await asShop('log', sales);
    expect(r.err).toBe('');
    expect(r.out).toMatch(/never went through/);
    expect(await verifyJson()).toMatchObject({ code: 0, state: 'VALID' });
  });

  it('leaves nothing behind when the node rejects the transaction', async () => {
    node.next = 'reject';
    expect((await asShop('log', sales)).code).toBe(2);
    expect(readdirSync(dir)).toEqual(['sales.csv']);
  });

  it('--every warns about long gaps, without failing', async () => {
    expect((await asShop('log', sales)).code).toBe(0);
    node.time += 5 * 86_400;
    appendFileSync(sales, '2,200\n');
    expect((await asShop('log', sales)).code).toBe(0);
    const r = await asShop('verify', sales, '--every', '2d');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/1 gap longer than expected, after anchor 1/);
    expect((await asShop('verify', sales, '--every', '9d')).out).not.toMatch(/longer than expected/);
    expect((await asShop('verify', sales, '--every', 'often')).err).toMatch(/--every must be/);
    expect(parseEvery('12h')).toBe(43_200_000);
  });

  it('stops with "not checked" when the indexer cannot be reached', async () => {
    expect((await asShop('log', sales)).code).toBe(0);
    const { run } = await import('../src/cli.js');
    const { makeStyle } = await import('../src/ui.js');
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l), style: makeStyle(false), errStyle: makeStyle(false), env: {} };
    const args = ['verify', sales, '--algod', node.url, '--indexer', 'http://127.0.0.1:9'];
    expect(await run(args, io)).toBe(2);
    expect(out.join('\n')).toMatch(/^NOT CHECKED/m);
    expect(await run([...args, '--skip-revocation-check'], io)).toBe(0);
    expect(out.join('\n')).toMatch(/did not look for revocations, nor for anchors missing/);
  });

  it('hashes prefixes in one pass like hashing each', async () => {
    const big = Buffer.alloc(2_500_000, 'line of text\n');
    const path = join(dir, 'big');
    writeFileSync(path, big);
    const sizes = [0, 0, 1, 1_048_576, 1_048_577, 2_500_000, 2_500_001];
    const { states, whole } = await hashPrefixes(path, sizes);
    sizes.slice(0, 6).forEach((n, i) => {
      expect(Buffer.from(states[i]!.hash!).equals(Buffer.from(fingerprint(big.subarray(0, n))))).toBe(true);
      expect(states[i]!.lines).toBe(big.subarray(0, n).toString().split('\n').length - 1);
    });
    expect(states[6]!.hash).toBeUndefined();
    expect(whole.size).toBe(2_500_000);
  });
});

// Last: these revoke the shop's key for good.
describe('revoked logs', () => {
  it('REVOKED from the anchor on, and what a thief publishes later is ignored', async () => {
    await threeAnchors();
    const second = parseLogChain(readFileSync(logFile(), 'utf8')).anchors[1]!.round;
    expect((await asShop('revoke', '--after', String(second), '--yes')).code).toBe(0);
    const r = await verifyJson();
    expect(r).toMatchObject({ code: 4, state: 'REVOKED', revoked: true });
    expect(r.reason).toMatch(/from anchor 3 on/);
    // a copy that stops before the revocation is fine: later anchors no longer count
    const chain = parseLogChain(readFileSync(logFile(), 'utf8'));
    chain.anchors.pop();
    writeFileSync(logFile(), serializeLogChain(chain));
    expect(await verifyJson()).toMatchObject({ code: 0, state: 'VALID' });
  });
});
