import { encode, decode } from '@msgpack/msgpack';
import algosdk from 'algosdk';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NETWORKS, parseManifest } from '@stele/core';
import { run, type Io } from '../src/cli.js';
import { createKeyFile } from '../src/keystore.js';
import { manifestPathFor } from '../src/folder.js';
import { makeStyle } from '../src/ui.js';

/**
 * End to end, against a local HTTP server that plays algod and indexer: it
 * accepts the signed transaction and serves it back in a raw block.
 */
const PASS = 'folder test passphrase';
const GH = NETWORKS.testnet.genesisHash;
let server: Server;
let url: string;
let rejectNext = false;
const sent: { round: number; txid: string; block: Uint8Array }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const path = req.url!.split('?')[0]!;
      const json = (o: object, code = 200) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(o));
      const msgpack = (b: Uint8Array) => res.writeHead(200, { 'content-type': 'application/msgpack' }).end(b);
      const last = 1000 + sent.length;
      if (path === '/v2/transactions/params') {
        return json({ 'consensus-version': 'x', fee: 0, 'genesis-hash': GH, 'genesis-id': 'testnet-v1.0', 'last-round': last, 'min-fee': 1000 });
      }
      if (path === '/v2/transactions/simulate') {
        return msgpack(encode({ 'last-round': last, version: 2, 'txn-groups': [{ 'group-usage': 3_000_000, 'txn-results': [] }] }));
      }
      if (path === '/v2/transactions' && req.method === 'POST') {
        if (rejectNext) {
          rejectNext = false;
          return json({ message: 'rejected by the test' }, 400);
        }
        const blob = new Uint8Array(Buffer.concat(chunks));
        const txid = algosdk.decodeSignedTransaction(blob).txn.txID();
        const round = last + 1;
        const stib = decode(blob, { useBigInt64: true }) as Record<string, any>;
        delete stib.txn.gen;
        delete stib.txn.gh;
        stib.hgi = true;
        const block = encode(
          { block: { gen: 'testnet-v1.0', gh: algosdk.base64ToBytes(GH), rnd: BigInt(round), ts: 1_797_000_000n, txns: [stib] } },
          { sortKeys: true, useBigInt64: true },
        );
        sent.push({ round, txid, block });
        return json({ txId: txid });
      }
      const pending = /^\/v2\/transactions\/pending\/(\w+)$/.exec(path);
      if (pending) {
        const t = sent.find((x) => x.txid === pending[1])!;
        const signed = (decode(t.block) as any).block.txns[0];
        return msgpack(encode({ 'confirmed-round': t.round, 'pool-error': '', txn: { txn: signed.txn } }));
      }
      const block = /^\/v2\/blocks\/(\d+)$/.exec(path);
      const found = block && sent.find((x) => x.round === Number(block[1]));
      if (found) return msgpack(found.block);
      if (path === '/v2/status') return json({ 'last-round': last, 'catchup-time': 0, 'last-version': '', 'next-version': '', 'next-version-round': 0, 'next-version-supported': true, 'stopped-at-unsupported-round': false, 'time-since-last-round': 0 });
      if (/^\/v2\/accounts\/\w+\/transactions$/.test(path)) return json({ transactions: [] });
      const acct = /^\/v2\/accounts\/(\w+)$/.exec(path);
      if (acct) {
        return json({ address: acct[1], amount: 5_000_000, 'min-balance': 100_000, 'amount-without-pending-rewards': 5_000_000, 'pending-rewards': 0, rewards: 0, round: last, status: 'Offline', 'total-apps-opted-in': 0, 'total-assets-opted-in': 0, 'total-created-apps': 0, 'total-created-assets': 0 });
      }
      return json({ message: `not in the fake: ${path}` }, 404);
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

let dir: string;
let data: string;
beforeEach(() => {
  process.env.STELE_PASSPHRASE = PASS;
  dir = mkdtempSync(join(tmpdir(), 'stele-folder-test-'));
  data = join(dir, 'data');
  mkdirSync(join(data, 'raw', 'deep'), { recursive: true });
  mkdirSync(join(data, '.git'));
  writeFileSync(join(data, 'readme.md'), 'hello');
  writeFileSync(join(data, 'raw', 'a.csv'), '1,2,3');
  writeFileSync(join(data, 'raw', 'deep', 'ñ.csv'), '4,5,6');
  writeFileSync(join(data, 'raw', 'x.tmp'), 'junk');
  writeFileSync(join(data, '.git', 'HEAD'), 'ref');
});
afterEach(() => {
  delete process.env.STELE_PASSPHRASE;
  rmSync(dir, { recursive: true, force: true });
});

const keyDir = mkdtempSync(join(tmpdir(), 'stele-folder-key-'));
const key = join(keyDir, 'key.json');
createKeyFile(key, PASS);
afterAll(() => rmSync(keyDir, { recursive: true, force: true }));

async function stele(...argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: Io = { out: (l) => stdout.push(l), err: (l) => stderr.push(l), style: makeStyle(false), errStyle: makeStyle(false), env: {} };
  const online = ['--algod', url, '--indexer', url, ...(argv[0] === 'sign' ? ['--key', key] : [])];
  const code = await run([...argv, ...online], io);
  return { code, out: stdout.join('\n'), err: stderr.join('\n') };
}

describe('signing and verifying a folder', () => {
  it('signs one manifest and verifies it; the folder itself is not touched', async () => {
    const signed = await stele('sign', data, '--exclude', '*.tmp');
    expect(signed.err).toBe('');
    expect(signed.code).toBe(0);
    expect(signed.out).toMatch(/3 files/);
    expect(signed.out).toMatch(/left out.*\.git\/, raw\/x\.tmp/);
    expect(readdirSync(dir).sort()).toEqual(['data', 'data.stele-manifest.json', 'data.stele-manifest.json.stele.json']);
    expect(readdirSync(data).sort()).toEqual(['.git', 'raw', 'readme.md']);
    const m = parseManifest(readFileSync(manifestPathFor(data), 'utf8'));
    expect(m.files.map((f) => f.path)).toEqual(['raw/a.csv', 'raw/deep/ñ.csv', 'readme.md']);

    const ok = await stele('verify', data);
    expect(ok.err).toBe('');
    expect(ok.code).toBe(0);
    expect(ok.out).toMatch(/^VALID {2}/m);
    expect(ok.out).toMatch(/3 of 3 signed files unchanged/);
    expect(ok.out).toMatch(/not checked.*\.git\/, raw\/x\.tmp/);
    // a trailing slash means the same folder
    expect((await stele('verify', data + '/')).code).toBe(0);
    // the manifest alone verifies too, saying what that does not cover
    const alone = await stele('verify', manifestPathFor(data));
    expect(alone.code).toBe(0);
    expect(alone.out).toMatch(/signed list only/);
  });

  it('reports every changed, missing and added file with exit code 1, in text and JSON', async () => {
    expect((await stele('sign', data)).code).toBe(0);
    writeFileSync(join(data, 'raw', 'a.csv'), '1,2,4'); // same size
    unlinkSync(join(data, 'readme.md'));
    writeFileSync(join(data, 'extra.txt'), 'new');
    writeFileSync(join(data, '.git', 'HEAD'), 'left out, so irrelevant');
    const text = await stele('verify', data);
    expect(text.code).toBe(1);
    expect(text.out).toMatch(/^CHANGED/m);
    expect(text.out).not.toMatch(/VALID/);
    expect(text.out).toMatch(/2 of 4 signed files unchanged, 1 changed, 1 missing, 1 added/);
    const json = await stele('verify', data, '--json');
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toMatchObject({
      valid: false,
      signatureValid: true,
      files: { signed: 4, unchanged: 2, changed: ['raw/a.csv'], missing: ['readme.md'], added: ['extra.txt'], notChecked: ['.git/'] },
    });
  });

  it('an edited manifest is INVALID, even if it matches the folder', async () => {
    expect((await stele('sign', data)).code).toBe(0);
    const path = manifestPathFor(data);
    writeFileSync(path, readFileSync(path, 'utf8').replace('"exclude": [', '"exclude": ["*",'));
    const r = await stele('verify', data);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^INVALID/m);
    const j = JSON.parse((await stele('verify', data, '--json')).out);
    expect(j).toMatchObject({ valid: false, signatureValid: false });
  });

  it('works for a moved folder with --manifest, and together with ordinary files', async () => {
    const note = join(dir, 'note.txt');
    writeFileSync(note, 'n');
    const before = sent.length;
    expect((await stele('sign', data, note)).code).toBe(0);
    expect(sent.length).toBe(before + 1); // one transaction for both
    expect((await stele('verify', note)).code).toBe(0);
    const copy = join(dir, 'elsewhere', 'copy');
    mkdirSync(copy, { recursive: true });
    expect((await stele('verify', copy)).err).toMatch(/no manifest found/);
    const r = await stele('verify', copy, '--manifest', manifestPathFor(data));
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/4 missing/);
    expect(r.out).toMatch(/signed as +data/);
  });

  it('--pdf writes a certificate for the manifest', async () => {
    const r = await stele('sign', data, '--pdf');
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    const pdf = manifestPathFor(data) + '.stele.pdf';
    expect(existsSync(pdf)).toBe(true);
    expect((await stele('verify', data, '--receipt', pdf)).code).toBe(0);
  });

  it('leaves nothing behind when the node rejects the transaction', async () => {
    rejectNext = true;
    const r = await stele('sign', data);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/rejected by the test/);
    expect(readdirSync(dir)).toEqual(['data']);
  });

  it('refuses to replace the manifest of an earlier signature', async () => {
    expect((await stele('sign', data)).code).toBe(0);
    const before = readFileSync(manifestPathFor(data), 'utf8');
    const r = await stele('sign', data);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/already exists/);
    expect(readFileSync(manifestPathFor(data), 'utf8')).toBe(before);
  });
});

describe('what a folder signature refuses', () => {
  it('links, unless excluded; and a file swapped for a link after signing is a change', async () => {
    const target = join(dir, 'outside');
    mkdirSync(target);
    // "junction" needs no special rights on Windows and is a plain link elsewhere
    symlinkSync(target, join(data, 'link'), 'junction');
    const refused = await stele('sign', data);
    expect(refused.code).toBe(2);
    expect(refused.err).toMatch(/links or special files.*link/);
    expect((await stele('sign', data, '--exclude', 'link')).code).toBe(0);
    expect((await stele('verify', data)).code).toBe(0);

    unlinkSync(join(data, 'readme.md'));
    symlinkSync(target, join(data, 'readme.md'), 'junction');
    const r = await stele('verify', data, '--json');
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).files.changed).toEqual(['readme.md']);
  });

  it('empty folders, files inside a signed folder, and misplaced options', async () => {
    const empty = join(dir, 'empty');
    mkdirSync(empty);
    expect((await stele('sign', empty)).err).toMatch(/no files to sign/);
    expect((await stele('sign', data, join(data, 'readme.md'))).err).toMatch(/is inside/);
    expect((await stele('sign', join(data, 'raw'), data)).err).toMatch(/is inside/);
    expect((await stele('sign', join(data, 'readme.md'), '--exclude', 'x')).err).toMatch(/only applies when signing a folder/);
    expect((await stele('sign', data, '--exclude', '../x')).err).toMatch(/invalid exclude/);
    expect((await stele('verify', join(data, 'readme.md'), '--manifest', 'x')).err).toMatch(/only applies when verifying a folder/);
    expect((await stele('pdf', data)).err).toMatch(/is a folder.*data\.stele-manifest\.json/);
    expect(existsSync(manifestPathFor(data))).toBe(false);
  });
});
