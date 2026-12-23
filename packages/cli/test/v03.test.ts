import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { run, type Io } from '../src/cli.js';
import { resolveConfig } from '../src/config.js';
import { COMMANDS } from '../src/help.js';
import { inspectKeyFile } from '../src/keystore.js';
import { openSigningContext } from '../src/submit.js';
import { makeStyle } from '../src/ui.js';

const dir = mkdtempSync(join(tmpdir(), 'stele-v03-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  delete process.env.STELE_PASSPHRASE;
});

function capture(): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, out: (l) => stdout.push(l), err: (l) => stderr.push(l), style: makeStyle(false), errStyle: makeStyle(false), env: {} };
}
const quiet = { log: () => {}, style: makeStyle(false) };

describe('Mainnet', () => {
  it('sign, revoke, link and unlink work on Mainnet with a Mainnet key (no key yet: points to keygen)', async () => {
    const file = join(dir, 'doc.txt');
    writeFileSync(file, 'x');
    const key = join(dir, 'no-mainnet-key.json');
    for (const argv of [
      ['sign', file, '--network', 'mainnet', '--key', key],
      ['revoke', '--after', 'now', '--network', 'mainnet', '--key', key],
      ['link', 'orcid:0000-0002-1825-0097', '--network', 'mainnet', '--key', key],
      ['unlink', 'orcid:0000-0002-1825-0097', '--network', 'mainnet', '--key', key],
    ]) {
      const io = capture();
      expect(await run(argv, io)).toBe(3);
      expect(io.stderr.join()).toMatch(/stele keygen\./);
    }
  });

  it('keygen creates per-network keys, and a key is only used on its own network', async () => {
    process.env.STELE_PASSPHRASE = 'network test passphrase';
    const key = join(dir, 'main.json');
    const io = capture();
    expect(await run(['keygen', '--network', 'mainnet', '--key', key], io)).toBe(0);
    expect(io.stdout.join('\n')).toMatch(/Algorand Mainnet/);
    expect(inspectKeyFile(key).network).toBe('mainnet');
    // a Mainnet key offered for a Testnet operation is refused before any network access
    const cfg = resolveConfig({ key, network: 'testnet' }, {});
    await expect(openSigningContext(cfg, quiet)).rejects.toThrow(/is a mainnet key, but this command is for testnet/);
    // and a Testnet key is refused for a Mainnet operation, before any network access
    const testKey = join(dir, 'test.json');
    expect(await run(['keygen', '--network', 'testnet', '--key', testKey], capture())).toBe(0);
    await expect(openSigningContext(resolveConfig({ key: testKey, network: 'mainnet' }, {}), quiet)).rejects.toThrow(/is a testnet key, but this command is for mainnet/);
  });

  it('default key files are per network', () => {
    expect(resolveConfig({}, {}).keyFile).toBe('.stele/mainnet-key.json');
    expect(resolveConfig({ network: 'testnet' }, {}).keyFile).toBe('.stele/testnet-key.json');
  });
});

describe('identity commands', () => {
  it('are listed in the help', async () => {
    for (const name of ['link', 'unlink', 'identity']) expect(COMMANDS.some((c) => c.name === name)).toBe(true);
    const io = capture();
    expect(await run(['help', 'link'], io)).toBe(0);
    expect(io.stdout.join('\n')).toMatch(/BOTH sides agree/);
  });

  it('validate the identity before anything else', async () => {
    let io = capture();
    expect(await run(['link'], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/needs an identity/);
    io = capture();
    expect(await run(['link', 'orcid:0000-0002-1825-0098', '--key', join(dir, 'none.json')], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/check digit/);
    io = capture();
    expect(await run(['link', 'facebook:me'], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/unknown identity type/);
    io = capture();
    expect(await run(['link', 'a', 'b'], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/takes one argument/);
  });

  it('identity checks the address argument', async () => {
    const io = capture();
    expect(await run(['identity', 'NOT-AN-ADDRESS'], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/not a valid Algorand address/);
  });

  it('identity without an address needs a key file', async () => {
    const io = capture();
    expect(await run(['identity', '--key', join(dir, 'missing.json')], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/give an address, or create a key/);
  });
});

describe('verify follows the receipt’s network', () => {
  it('a Mainnet receipt is refused when --network testnet is forced', async () => {
    const file = join(dir, 'm.txt');
    writeFileSync(file, 'm');
    const receipt = JSON.parse(readFileSync(new URL('../../../test-vectors/vectors.json', import.meta.url), 'utf8')) && {
      protocol: 'stele', v: 1, network: 'mainnet', txid: 'T'.repeat(52), round: 1, signer: 'A'.repeat(58), alg: 'sha512',
      file: { name: 'm.txt', hash: 'ab'.repeat(64) }, salt: '00'.repeat(32), merkle: { index: 0, path: [] },
    };
    writeFileSync(file + '.stele.json', JSON.stringify(receipt));
    const io = capture();
    expect(await run(['verify', file, '--network', 'testnet'], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/receipt is for mainnet/);
  });
});
