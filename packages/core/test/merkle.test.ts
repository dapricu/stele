import { describe, expect, it } from 'vitest';
import { MerkleTree, bytesEqual, expectedSides, fingerprint, nodeHash, rootFromPath, utf8, verifyPath } from '../src/index.js';

const leaves = (n: number) => Array.from({ length: n }, (_, i) => fingerprint(utf8(`leaf ${i}`)));

describe('MerkleTree', () => {
  it('root of one leaf is the leaf', () => {
    const [l] = leaves(1);
    const t = new MerkleTree([l!]);
    expect(bytesEqual(t.root, l!)).toBe(true);
    expect(t.proof(0)).toEqual([]);
  });

  it('promotes the odd last node unchanged (no duplication)', () => {
    const [a, b, c] = leaves(3);
    const root = new MerkleTree([a!, b!, c!]).root;
    expect(bytesEqual(root, nodeHash(nodeHash(a!, b!), c!))).toBe(true);
    expect(bytesEqual(root, nodeHash(nodeHash(a!, b!), nodeHash(c!, c!)))).toBe(false);
  });

  it('every proof verifies for n = 1..33, and its shape matches expectedSides', () => {
    for (let n = 1; n <= 33; n++) {
      const ls = leaves(n);
      const t = new MerkleTree(ls);
      for (let i = 0; i < n; i++) {
        const p = t.proof(i);
        expect(bytesEqual(rootFromPath(ls[i]!, p), t.root)).toBe(true);
        expect(p.map((s) => s.side)).toEqual(expectedSides(i, n));
        expect(verifyPath(ls[i]!, p, i, n, t.root)).toBe(true);
      }
    }
  });

  it('rejects a path whose shape does not fit the claimed index', () => {
    const ls = leaves(4);
    const t = new MerkleTree(ls);
    expect(verifyPath(ls[0]!, t.proof(0), 1, 4, t.root)).toBe(false);
    expect(verifyPath(ls[0]!, t.proof(0), 0, 5, t.root)).toBe(false);
    expect(verifyPath(ls[0]!, t.proof(0), 4, 4, t.root)).toBe(false);
  });

  it('rejects empty trees and bad leaves', () => {
    expect(() => new MerkleTree([])).toThrow();
    expect(() => new MerkleTree([new Uint8Array(32)])).toThrow();
  });
});
