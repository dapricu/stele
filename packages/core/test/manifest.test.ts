import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  compareWithManifest,
  excludeMatcher,
  fingerprint,
  folderMatches,
  normalizeExclude,
  parseManifest,
  serializeManifest,
  toHex,
  utf8,
  type ManifestEntry,
} from '../src/index.js';

const VEC_DIR = join(import.meta.dirname, '..', '..', '..', 'test-vectors');
const vector = JSON.parse(readFileSync(join(VEC_DIR, 'vectors.json'), 'utf8')).manifest;
const entry = (path: string, text = path): ManifestEntry => ({ path, size: utf8(text).length, sha512: fingerprint(utf8(text)) });
const text = (files: ManifestEntry[], exclude: string[] = []) => serializeManifest({ folder: 'd', exclude, files });

describe('manifest format', () => {
  it('matches the independently generated vector', () => {
    const files = ['unicode.txt', 'pattern.bin', 'hello.txt', 'empty.bin'].map((path) => {
      const bytes = new Uint8Array(readFileSync(join(VEC_DIR, 'files', path)));
      return { path, size: bytes.length, sha512: fingerprint(bytes) };
    });
    const out = serializeManifest({ folder: vector.folder, exclude: ['.git', '*.tmp', '.git'], files });
    expect(out).toBe(vector.text);
    expect(toHex(fingerprint(utf8(out)))).toBe(vector.hash);
  });

  it('is the same whatever order the files were listed in, sorted by UTF-8 bytes', () => {
    // U+FF5E sorts before U+1F600 in UTF-8, but after it in UTF-16.
    const files = ['b', 'a/z', 'a.txt', '\u{1F600}', '\uFF5E'].map((p) => entry(p));
    expect(text(files)).toBe(text([...files].reverse()));
    expect(parseManifest(text(files)).files.map((f) => f.path)).toEqual(['a.txt', 'a/z', 'b', '\uFF5E', '\u{1F600}']);
  });

  it('round-trips awkward names', () => {
    const files = ['a "quoted".txt', 'new\nline', 'back\\slash', 'ñandú/ß.md'].map((p) => entry(p));
    expect(parseManifest(text(files)).files).toHaveLength(4);
  });

  it('refuses manifests that two verifiers could read differently', () => {
    const good = JSON.parse(text([entry('a'), entry('b')], ['x']));
    const bad = (change: (m: any) => void) => {
      const m = structuredClone(good);
      change(m);
      return () => parseManifest(JSON.stringify(m));
    };
    expect(bad(() => {})).not.toThrow();
    expect(bad((m) => (m['stele-manifest'] = 2))).toThrow(/version/);
    expect(bad((m) => (m.alg = 'md5'))).toThrow(/alg/);
    expect(bad((m) => (m.files = []))).toThrow(/non-empty/);
    expect(bad((m) => m.files.reverse())).toThrow(/out of order/);
    expect(bad((m) => (m.files[1] = m.files[0]))).toThrow(/duplicated/);
    expect(bad((m) => (m.files[0].sha512 = m.files[0].sha512.toUpperCase()))).toThrow(/lowercase hex/);
    expect(bad((m) => (m.files[0].size = -1))).toThrow(/size/);
    expect(bad((m) => (m.exclude = ['x/']))).toThrow(/canonical/);
    for (const p of ['../a', '/a', 'a//b', './a', '', 'cafe\u0301']) {
      expect(bad((m) => (m.files = [{ ...m.files[0], path: p }])), p).toThrow(/relative path/);
    }
    expect(() => parseManifest('nope')).toThrow(/not valid JSON/);
    expect(() => parseManifest('{"protocol":"stele"}')).toThrow(/not a Stele folder manifest/);
  });
});

describe('comparing a folder with its manifest', () => {
  const m = parseManifest(text([entry('a'), entry('b'), entry('c'), entry('link')]));

  it('reports changed, missing and added files', () => {
    const d = compareWithManifest(m, [entry('a'), entry('b', 'X'), entry('new'), entry('link')]);
    expect(d).toEqual({ unchanged: 2, changed: ['b'], missing: ['c'], added: ['new'] });
    expect(folderMatches(d)).toBe(false);
    expect(folderMatches(compareWithManifest(m, m.files))).toBe(true);
  });

  it('never accepts a link: it is a change if listed, an addition if not', () => {
    const d = compareWithManifest(m, [entry('a'), entry('b'), entry('c')], ['link', 'other-link']);
    expect(d).toEqual({ unchanged: 3, changed: ['link'], missing: [], added: ['other-link'] });
  });
});

describe('exclude patterns', () => {
  const hits = (pattern: string, paths: string[]) => paths.filter(excludeMatcher([pattern]));

  it('a name matches at any depth, a path only from the top', () => {
    expect(hits('tmp', ['tmp', 'a/tmp', 'tmpx', 'tmp/a'])).toEqual(['tmp', 'a/tmp']);
    expect(hits('*.log', ['x.log', 'a/y.log', 'x.logs', '.log'])).toEqual(['x.log', 'a/y.log', '.log']);
    expect(hits('build/cache', ['build/cache', 'a/build/cache', 'cache'])).toEqual(['build/cache']);
  });
  it('* and ? do not cross a slash, and other characters are literal', () => {
    expect(hits('a/*', ['a/b', 'a/b/c'])).toEqual(['a/b']);
    expect(hits('a?b/c', ['a/b/c', 'axb/c'])).toEqual(['axb/c']);
    expect(hits('*/*.c', ['x/y.c', 'x/y/z.c', 'y.c'])).toEqual(['x/y.c']);
    expect(hits('a.b[c]', ['a.b[c]', 'axbc'])).toEqual(['a.b[c]']);
    expect(hits('*a*b', ['xaxxb', 'ab', 'ba'])).toEqual(['xaxxb', 'ab']);
  });
  it('a hostile pattern cannot hang the verifier', () => {
    const start = performance.now();
    expect(hits('*a'.repeat(100) + 'b', ['a'.repeat(5000)])).toEqual([]);
    expect(performance.now() - start).toBeLessThan(2000);
  });
  it('are normalised, and useless ones are refused', () => {
    expect(normalizeExclude('./build/')).toBe('build');
    for (const p of ['', '/', '/abs', '../x', 'a/../b', 'a//b']) expect(() => normalizeExclude(p), p).toThrow(/invalid exclude/);
  });
});
