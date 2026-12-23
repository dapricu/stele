import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { parseLogChain, toHex } from '@stele/core';
import { createKeyFile } from '../src/keystore.js';
import { FakeNode } from './fake-node.js';

const PASS = 'expected test passphrase';
const node = new FakeNode();
const keys = mkdtempSync(join(tmpdir(), 'stele-expect-key-'));
const [shop, ana, thief] = ['shop', 'ana', 'thief'].map((n) => {
  const path = join(keys, n + '.json');
  const address = createKeyFile(path, PASS);
  return { address, run: (...argv: string[]) => node.stele(path, ...argv) };
}) as [Account, Account, Account];
interface Account {
  address: string;
  run: (...argv: string[]) => Promise<{ code: number; out: string; err: string }>;
}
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
  dir = mkdtempSync(join(tmpdir(), 'stele-expect-test-'));
  file = join(dir, 'sales.csv');
  writeFileSync(file, 'one\n');
});
afterEach(() => {
  delete process.env.STELE_PASSPHRASE;
  rmSync(dir, { recursive: true, force: true });
});
const json = async (...argv: string[]) => {
  const r = await shop.run('verify', ...argv, '--json');
  return { code: r.code, ...JSON.parse(r.out) };
};
const logId = () => toHex(parseLogChain(readFileSync(file + '.stele-log.json', 'utf8')).id);

describe('--signer', () => {
  it('a file replaced and signed again by someone else is no longer accepted', async () => {
    expect((await shop.run('sign', file)).code).toBe(0);
    const good = await shop.run('verify', file, '--signer', shop.address);
    expect(good.code).toBe(0);
    expect(good.out).toMatch(/^VALID/m);
    expect(good.out).toMatch(/expected +signed by the account named/);

    writeFileSync(file, 'one, but false\n');
    unlinkSync(file + '.stele.json');
    expect((await thief.run('sign', file)).code).toBe(0);
    expect((await shop.run('verify', file)).code).toBe(0); // valid, by another account
    const r = await shop.run('verify', file, '--signer', shop.address);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^UNEXPECTED/m);
    expect(r.out).not.toMatch(/^VALID/m);
    expect(r.out).toContain(thief.address); // and says who it was
    expect(await json(file, '--signer', shop.address)).toMatchObject({ code: 1, valid: false, state: 'UNEXPECTED', signatureValid: true, expected: { met: false } });
  });

  it('every account named must have signed; others may have', async () => {
    expect((await shop.run('sign', file)).code).toBe(0);
    const both = ['--signer', shop.address, '--signer', ana.address];
    const one = await json(file, ...both);
    expect(one).toMatchObject({ code: 1, state: 'UNEXPECTED' });
    expect(one.reason).toBe(`there is no valid signature by ${ana.address}`);
    expect((await ana.run('sign', file)).code).toBe(0);
    expect(await json(file, ...both)).toMatchObject({ code: 0, valid: true, expected: { met: true } });
    expect((await thief.run('sign', file)).code).toBe(0);
    expect((await json(file, ...both)).code).toBe(0);
  });

  it('a receipt that does not verify does not count as a signature', async () => {
    expect((await shop.run('sign', file)).code).toBe(0);
    expect((await ana.run('sign', file)).code).toBe(0);
    const extra = `${file}.stele.${ana.address.slice(0, 8)}.json`;
    writeFileSync(extra, readFileSync(extra, 'utf8').replace(/"salt": "../, '"salt": "00'));
    const r = await shop.run('verify', file, '--signer', ana.address);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/also +there is no valid signature by/);
  });

  it('works for folders', async () => {
    const data = join(dir, 'data');
    mkdirSync(data);
    writeFileSync(join(data, 'a'), '1');
    expect((await shop.run('sign', data)).code).toBe(0);
    expect((await shop.run('verify', data, '--signer', shop.address)).code).toBe(0);
    expect((await json(data, '--signer', ana.address)).state).toBe('UNEXPECTED');
  });

  it('says NOT CHECKED, not met, when it cannot be checked', async () => {
    expect((await shop.run('log', file)).code).toBe(0);
    node.indexer = 'wrong';
    expect(await json(file, '--signer', shop.address)).toMatchObject({ code: 2, state: 'NOT CHECKED', valid: false, expected: { met: false } });
  });
});

describe('logs', () => {
  it('a log started again by someone else, or again by its owner, is not the one expected', async () => {
    expect((await shop.run('log', file)).code).toBe(0);
    const id = logId();
    const expected = ['--log-id', id.toUpperCase(), '--signer', shop.address];
    expect(await json(file, ...expected)).toMatchObject({ code: 0, valid: true });

    for (const [who, reason] of [[shop, /different log/], [thief, /different log/]] as const) {
      unlinkSync(file + '.stele-log.json');
      writeFileSync(file, 'another history\n');
      expect((await who.run('log', file)).code).toBe(0);
      expect((await json(file)).code).toBe(0);
      const r = await json(file, ...expected);
      expect(r).toMatchObject({ code: 1, state: 'UNEXPECTED' });
      expect(r.reason).toMatch(reason);
    }
    expect((await json(file, '--signer', shop.address)).reason).toMatch(/the log is kept by/);
  });

  it("an expected auditor's signature does not vouch for whoever keeps the log", async () => {
    expect((await thief.run('log', file)).code).toBe(0);
    expect((await ana.run('sign', file)).code).toBe(0);
    appendFileSync(file, 'added later\n');
    expect((await thief.run('log', file)).code).toBe(0);
    expect((await json(file)).code).toBe(0);
    expect(await json(file, '--signer', ana.address)).toMatchObject({ code: 1, state: 'UNEXPECTED' });
    expect((await json(file, '--signer', ana.address, '--signer', thief.address)).code).toBe(0);
  });
});

describe('the options themselves', () => {
  it('take whole values only, and never pass in silence', async () => {
    expect((await shop.run('sign', file)).code).toBe(0);
    expect((await shop.run('verify', file, '--signer', 'A'.repeat(52) + 'Y5HFKQ')).code).toBe(1); // well written, and not the signer
    for (const [args, message] of [
      [['--signer', shop.address.slice(0, 8)], /full Algorand address/],
      [['--signer', 'shark.lumirogue.algo'], /full Algorand address/],
      // the same bytes to a lenient decoder, and a wrong checksum
      [['--signer', 'A'.repeat(52) + 'Y5HFKR'], /full Algorand address/],
      [['--signer', 'A'.repeat(52) + 'Y5HFKA'], /full Algorand address/],
      [['--log-id', 'abcd'], /64 hexadecimal/],
      [['--log-id', 'ab'.repeat(32)], /only applies to a file with a log/],
    ] as const) {
      const r = await shop.run('verify', file, ...args);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(message);
    }
    expect((await shop.run('log', file)).code).toBe(0);
    expect((await shop.run('verify', file, '--receipt', file + '.stele.json', '--log-id', logId())).err).toMatch(/cannot be used with --receipt/);
  });

  it('report says whether it was what was expected', async () => {
    expect((await shop.run('sign', file)).code).toBe(0);
    const out = join(dir, 'r.pdf');
    expect((await shop.run('report', file, '--signer', ana.address, '--out', out)).code).toBe(1);
    const pdf = await PDFDocument.load(new Uint8Array(readFileSync(out)), { updateMetadata: false });
    expect(pdf.getSubject()).toMatch(/^UNEXPECTED/);
  });
});
