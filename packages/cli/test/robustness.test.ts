import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseReceipt } from '@stele/core';
import { createKeyFile } from '../src/keystore.js';
import { FakeNode } from './fake-node.js';

const PASS = 'robustness test passphrase';
const node = new FakeNode();
const keys = mkdtempSync(join(tmpdir(), 'stele-robust-key-'));
const key = join(keys, 'key.json');
const other = join(keys, 'other.json');
createKeyFile(key, PASS);
createKeyFile(other, PASS);
beforeAll(() => node.start());
afterAll(() => {
  node.stop();
  rmSync(keys, { recursive: true, force: true });
});
let dir: string;
let file: string;
beforeEach(() => {
  process.env.STELE_PASSPHRASE = PASS;
  node.indexer = 'ok';
  dir = mkdtempSync(join(tmpdir(), 'stele-robust-test-'));
  file = join(dir, 'a.csv');
  writeFileSync(file, 'one\n');
});
afterEach(() => {
  delete process.env.STELE_PASSPHRASE;
  rmSync(dir, { recursive: true, force: true });
});
const stele = (...argv: string[]) => node.stele(key, ...argv);

describe('the connection drops while sending', () => {
  it('sign keeps the draft receipt: the signature may exist', async () => {
    node.next = 'cut';
    const r = await stele('sign', file);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/may have been accepted/);
    expect(readdirSync(dir)).toContain('a.csv.stele.json.pending');
    expect((await stele('verify', file, '--receipt', file + '.stele.json.pending')).code).toBe(0);
  });

  it('log picks up where it left off, instead of losing the log for good', async () => {
    expect((await stele('log', file)).code).toBe(0);
    appendFileSync(file, 'two\n');
    node.next = 'cut';
    expect((await stele('log', file)).code).toBe(2);
    appendFileSync(file, 'three\n');
    const r = await stele('log', file);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect((await stele('verify', file)).code).toBe(0);
  });
});

describe('an indexer that cannot be relied on', () => {
  for (const how of ['wrong', 'stuck'] as const) {
    it(`${how}: verify does not answer VALID`, async () => {
      expect((await stele('sign', file)).code).toBe(0);
      node.indexer = how;
      const r = await stele('verify', file);
      expect(r.out + r.err).not.toMatch(/^VALID/m);
      expect(r.code).toBe(2);
      expect((await stele('verify', file, '--skip-revocation-check')).code).toBe(0);
    }, 30_000);
    it(`${how}: nor for a log`, async () => {
      expect((await stele('log', file)).code).toBe(0);
      node.indexer = how;
      const r = await stele('verify', file);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/^NOT CHECKED/m);
    }, 30_000);
  }
});

describe('files that must never be lost', () => {
  it('report --force refuses to replace receipts and log files', async () => {
    expect((await stele('log', file)).code).toBe(0);
    expect((await stele('sign', file)).code).toBe(0);
    for (const p of [file + '.stele-log.json', file + '.stele.json']) {
      const before = readFileSync(p, 'utf8');
      const r = await stele('report', file, '--out', p, '--force');
      expect(r.err).toMatch(/refusing to write/);
      expect(readFileSync(p, 'utf8')).toBe(before);
    }
  });
});

describe('smaller things', () => {
  it('--receipt also accepts a signature of an earlier state of a log', async () => {
    expect((await stele('log', file)).code).toBe(0);
    expect((await node.stele(other, 'sign', file)).code).toBe(0);
    appendFileSync(file, 'two\n');
    expect((await stele('log', file)).code).toBe(0);
    const r = await stele('verify', file, '--receipt', file + '.stele.json');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/covers +the log up to anchor 1/);
    expect(r.out).not.toMatch(/^The file existed byte for byte/m);
  });

  it('a receipt cannot name a network that is not one', async () => {
    expect((await stele('sign', file)).code).toBe(0);
    const o = JSON.parse(readFileSync(file + '.stele.json', 'utf8'));
    for (const network of ['toString', 'constructor', '__proto__']) expect(() => parseReceipt({ ...o, network })).toThrow(/unknown network/);
  });

  it('two runs at the same time do not anchor twice', async () => {
    const before = node.txs.length;
    const [a, b] = await Promise.all([stele('log', file), stele('log', file)]);
    expect([a.code, b.code].sort()).toEqual([0, 2]);
    expect(node.txs.length).toBe(before + 1);
    expect(existsSync(file + '.stele-log.json')).toBe(true);
    expect((await stele('verify', file)).code).toBe(0);
  });
});

describe('Mainnet, the default network', () => {
  const real = new FakeNode('mainnet');
  const realKey = join(keys, 'mainnet.json');
  beforeAll(async () => {
    createKeyFile(realKey, PASS, 'mainnet');
    await real.start();
  });
  afterAll(() => real.stop());

  it('nothing is published without typing "mainnet" or passing --yes', async () => {
    const tty = process.stdin.isTTY;
    process.stdin.isTTY = false; // nobody there to answer
    try {
      for (const argv of [['sign', file], ['log', file], ['revoke', '--after', '5'], ['link', 'dns:example.org']]) {
        const r = await real.stele(realKey, ...argv);
        expect(r.code, argv[0]).toBe(2);
        expect(r.err).toMatch(/confirmation needed/);
      }
      expect(real.txs).toHaveLength(0);
      expect(readdirSync(dir)).toEqual(['a.csv']);
    } finally {
      process.stdin.isTTY = tty;
    }
    const yes = await real.stele(realKey, 'sign', file, '--yes');
    expect(yes.err).toBe('');
    expect(real.txs).toHaveLength(1);
    const ok = await real.stele(realKey, 'verify', file);
    expect(ok.code).toBe(0);
    expect(ok.out).toMatch(/Algorand Mainnet/);
  });

  it('a Testnet key or node is never used by mistake', async () => {
    expect((await real.stele(key, 'sign', file, '--yes')).err).toMatch(/is a testnet key/);
    expect((await node.stele(realKey, 'sign', file, '--yes', '--network', 'mainnet')).err).toMatch(/not Algorand Mainnet/);
  });
});
