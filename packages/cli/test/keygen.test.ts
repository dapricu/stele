import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { run, type Io } from '../src/cli.js';
import { loadAccount } from '../src/keystore.js';
import { makeStyle } from '../src/ui.js';

const dir = mkdtempSync(join(tmpdir(), 'stele-keygen-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  delete process.env.STELE_PASSPHRASE;
});

function capture(): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, out: (l) => stdout.push(l), err: (l) => stderr.push(l), style: makeStyle(false), errStyle: makeStyle(false), env: {} };
}

describe('stele keygen', () => {
  it('creates an encrypted key, shows only the address, and never overwrites', async () => {
    const key = join(dir, 'k.json');
    process.env.STELE_PASSPHRASE = 'keygen test passphrase';
    let io = capture();
    expect(await run(['keygen', '--key', key], io)).toBe(0);
    const out = io.stdout.join('\n');
    const address = loadAccount(key, 'keygen test passphrase').address;
    expect(out).toContain(address);
    // the mnemonic never appears in the output
    const body = JSON.parse(readFileSync(key, 'utf8'));
    expect(body.mnemonic).toBeUndefined();
    expect(out).not.toMatch(/\b([a-z]+ ){24}[a-z]+\b/);

    const before = readFileSync(key, 'utf8');
    io = capture();
    expect(await run(['keygen', '--key', key], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/already exists.*never overwrites/);
    expect(readFileSync(key, 'utf8')).toBe(before);
  });

  it('refuses a short passphrase and writes nothing', async () => {
    const key = join(dir, 'short.json');
    process.env.STELE_PASSPHRASE = 'short';
    const io = capture();
    expect(await run(['keygen', '--key', key], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/at least 12/);
    expect(() => readFileSync(key)).toThrow();
  });
});

describe('stele sign without a key', () => {
  it('points to "stele keygen" (exit 3) before asking for anything', async () => {
    const file = join(dir, 'doc.txt');
    writeFileSync(file, 'hello');
    const io = capture();
    expect(await run(['sign', file, '--key', join(dir, 'missing.json')], io)).toBe(3);
    expect(io.stderr.join()).toMatch(/stele keygen/);
  });
});
