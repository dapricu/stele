import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseManifest } from '@stele/core';
import { FakeNode } from './fake-node.js';
import { createKeyFile } from '../src/keystore.js';
import { manifestPathFor } from '../src/folder.js';

const PASS = 'folder test passphrase';
const node = new FakeNode();
beforeAll(() => node.start());
afterAll(() => node.stop());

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

const stele = (...argv: string[]) => node.stele(key, ...argv);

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

  it('a manifest swapped while it is being checked is noticed', async () => {
    expect((await stele('sign', data)).code).toBe(0);
    const path = manifestPathFor(data);
    const text = readFileSync(path, 'utf8');
    writeFileSync(join(data, 'planted.exe'), 'x');
    node.onSearch = () => writeFileSync(path, text.replace('"exclude": [', '"exclude": ["*.exe",'));
    const r = await stele('verify', data);
    node.onSearch = undefined;
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/changed while it was being checked/);
  });

  it('works for a moved folder with --manifest, and together with ordinary files', async () => {
    const note = join(dir, 'note.txt');
    writeFileSync(note, 'n');
    const before = node.txs.length;
    expect((await stele('sign', data, note)).code).toBe(0);
    expect(node.txs.length).toBe(before + 1); // one transaction for both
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
    node.next = 'reject';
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

  // macOS treats these two names as the same file, so there it cannot happen.
  it.skipIf(process.platform === 'darwin')('two names that are only told apart by how an accent is encoded', async () => {
    writeFileSync(join(data, 'caf\u00e9'), 'one');
    writeFileSync(join(data, 'cafe\u0301'), 'two');
    const r = await stele('sign', data);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/same name once Unicode is normalised/);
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
