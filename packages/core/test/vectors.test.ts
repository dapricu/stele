import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MerkleTree,
  decodeNote,
  encodeAttestationNote,
  encodeIdentityNote,
  encodeRevocationNote,
  fingerprint,
  fromHex,
  leafHash,
  prepareAttestation,
  rootFromPath,
  toHex,
  verifyPath,
} from '../src/index.js';

const VEC_DIR = join(import.meta.dirname, '..', '..', '..', 'test-vectors');
const vectors = JSON.parse(readFileSync(join(VEC_DIR, 'vectors.json'), 'utf8'));
const file = (name: string) => new Uint8Array(readFileSync(join(VEC_DIR, 'files', name)));

describe('single-file vectors', () => {
  for (const v of vectors.single) {
    it(`${v.file} / salt ${v.salt.slice(0, 8)}…${v.tag ? ` / tag "${v.tag}"` : ''}`, () => {
      const bytes = file(v.file);
      const h = fingerprint(bytes);
      expect(toHex(h)).toBe(v.hash);
      const leaf = leafHash(fromHex(v.salt), h);
      expect(toHex(leaf)).toBe(v.leaf);
      expect(toHex(new MerkleTree([leaf]).root)).toBe(v.root);

      const note = encodeAttestationNote({ root: leaf, n: 1, tag: v.tag });
      expect(toHex(note)).toBe(v.note);
      expect(note.length).toBe(v.noteLength);

      // Full sign-side pipeline with the fixed salt gives the same bytes.
      const prep = prepareAttestation([{ name: v.file, bytes, salt: fromHex(v.salt) }], { tag: v.tag });
      expect(toHex(prep.note)).toBe(v.note);
      expect(prep.items[0]!.path).toEqual([]);

      const decoded = decodeNote(fromHex(v.note));
      expect(decoded).toMatchObject({ kind: 'attestation', v: 1, alg: 'sha512', n: 1 });
      if (decoded.kind === 'attestation') {
        expect(toHex(decoded.root)).toBe(v.root);
        expect(decoded.tag).toBe(v.tag);
      }
    });
  }
});

describe('batch vectors (tree format for v0.2)', () => {
  for (const b of vectors.batches) {
    it(`n=${b.n}`, () => {
      const prep = prepareAttestation(
        b.files.map((name: string, i: number) => ({ name, bytes: file(name), salt: fromHex(b.salts[i]) })),
        { tag: b.tag },
      );
      expect(prep.items.map((it) => toHex(it.leaf))).toEqual(b.leaves);
      expect(toHex(prep.root)).toBe(b.root);
      expect(toHex(prep.note)).toBe(b.note);
      for (const p of b.proofs) {
        const mine = prep.items[p.index]!.path.map((s) => ({ side: s.side, hash: toHex(s.hash) }));
        expect(mine).toEqual(p.path);
        const path = p.path.map((s: { side: 'left' | 'right'; hash: string }) => ({ side: s.side, hash: fromHex(s.hash) }));
        const leaf = fromHex(b.leaves[p.index]);
        expect(toHex(rootFromPath(leaf, path))).toBe(b.root);
        expect(verifyPath(leaf, path, p.index, b.n, fromHex(b.root))).toBe(true);
      }
    });
  }
});

describe('revocation vectors', () => {
  for (const r of vectors.revocations) {
    it(`revoke_after=${r.revoke_after}`, () => {
      expect(toHex(encodeRevocationNote(r.revoke_after))).toBe(r.note);
      expect(decodeNote(fromHex(r.note))).toEqual({ kind: 'revocation', v: 1, revokeAfter: r.revoke_after });
    });
  }
});

describe('identity vectors', () => {
  for (const v of vectors.identities) {
    it(`${v.action} ${v.id}`, () => {
      expect(toHex(encodeIdentityNote(v.action, v.id))).toBe(v.note);
      expect(decodeNote(fromHex(v.note))).toEqual({ kind: v.action, v: 1, id: v.id });
    });
  }
});
