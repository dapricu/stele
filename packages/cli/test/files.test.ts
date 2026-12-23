import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fingerprint, toHex } from '@stele/core';
import { expandFileArgs, hashFile, isSteleArtifact } from '../src/files.js';

const dir = mkdtempSync(join(tmpdir(), 'stele-files-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
for (const n of ['b.csv', 'a.csv', 'c.txt', 'a.csv.stele.json', 'a.csv.stele.pdf']) writeFileSync(join(dir, n), n);
mkdirSync(join(dir, 'sub'));

describe('expandFileArgs', () => {
  it('expands wildcards in the file name, sorted, skipping Stele receipts and certificates', () => {
    expect(expandFileArgs([join(dir, '*.csv')])).toEqual([join(dir, 'a.csv'), join(dir, 'b.csv')]);
    expect(expandFileArgs([join(dir, '?.txt')])).toEqual([join(dir, 'c.txt')]);
    expect(expandFileArgs([join(dir, '*')]).map((p) => p.slice(dir.length + 1))).toEqual(['a.csv', 'b.csv', 'c.txt']);
  });
  it('keeps the given order and removes duplicates', () => {
    const c = join(dir, 'c.txt');
    expect(expandFileArgs([c, join(dir, '*.csv'), c, join(dir, 'a.csv')])).toEqual([c, join(dir, 'a.csv'), join(dir, 'b.csv')]);
  });
  it('keeps folders that are named, but never picks them by wildcard', () => {
    expect(expandFileArgs([join(dir, 'sub')])).toEqual([join(dir, 'sub')]);
    expect(() => expandFileArgs([join(dir, 'su*')])).toThrow(/no files match/);
  });
  it('explains missing files and empty matches', () => {
    expect(() => expandFileArgs([join(dir, 'nope.txt')])).toThrow(/no such file/);
    expect(() => expandFileArgs([join(dir, '*.docx')])).toThrow(/no files match/);
    expect(() => expandFileArgs([join(dir, 's*', 'x.txt')])).toThrow(/only supported in the file name/);
  });
  it('recognises Stele artifacts', () => {
    expect(isSteleArtifact('x.pdf.stele.json')).toBe(true);
    expect(isSteleArtifact('x.pdf.stele.pdf')).toBe(true);
    expect(isSteleArtifact('x.stele.json.pending')).toBe(true);
    expect(isSteleArtifact('data.stele-manifest.json')).toBe(true);
    expect(isSteleArtifact('stele.json')).toBe(false);
  });
});

describe('hashFile', () => {
  it('streams to the same SHA-512 as hashing the bytes, including large and empty files', async () => {
    const big = new Uint8Array(3 * 1024 * 1024 + 17).map((_, i) => (i * 7) & 255);
    for (const [name, data] of [['empty.bin', new Uint8Array()], ['big.bin', big]] as const) {
      writeFileSync(join(dir, name), data);
      const { sha512, size } = await hashFile(join(dir, name));
      expect(toHex(sha512)).toBe(toHex(fingerprint(data)));
      expect(size).toBe(data.length);
    }
  });
});
