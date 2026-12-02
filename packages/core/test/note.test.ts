import { encode } from '@msgpack/msgpack';
import { describe, expect, it } from 'vitest';
import { NOTE_PREFIX, concatBytes, decodeNote, encodeAttestationNote, utf8 } from '../src/index.js';

const root = new Uint8Array(64).fill(9);
const raw = (body: unknown) => concatBytes(NOTE_PREFIX, encode(body));

describe('note encoding', () => {
  it('round-trips, with and without tag', () => {
    for (const tag of [undefined, '', 'paper', 'ünïcode']) {
      const note = encodeAttestationNote({ root, n: 1, tag });
      const d = decodeNote(note);
      expect(d).toMatchObject({ kind: 'attestation', v: 1, alg: 'sha512', n: 1 });
      expect((d as { tag?: string }).tag).toBe(tag);
    }
  });

  it('rejects anything but the canonical encoding', () => {
    // other key order
    expect(() => decodeNote(raw({ tag: 't', root, v: 1, n: 3, alg: 'sha512' }))).toThrow(/canonical/);
    // unknown extra key
    expect(() => decodeNote(concatBytes(NOTE_PREFIX, encode({ alg: 'sha512', n: 1, root, v: 1, x: 1 }, { sortKeys: true })))).toThrow(/canonical/);
    expect(() => decodeNote(concatBytes(NOTE_PREFIX, encode({ revoke_after: 5, v: 1, x: 1 }, { sortKeys: true })))).toThrow(/canonical/);
    // duplicate key: map of 5 entries where "n" appears twice (msgpack decoders keep the last one)
    const canonical = encodeAttestationNote({ root, n: 1 });
    const dup = concatBytes(NOTE_PREFIX, new Uint8Array([0x85, 0xa1, 0x6e, 0x02]), canonical.subarray(NOTE_PREFIX.length + 1));
    expect(() => decodeNote(dup)).toThrow(/canonical/);
    // non-minimal integer (n as uint8 0xcc 0x01 instead of fixint 0x01)
    const body = Array.from(canonical.subarray(NOTE_PREFIX.length));
    const nAt = body.findIndex((b, i) => b === 0xa1 && body[i + 1] === 0x6e) + 2;
    const nonMinimal = concatBytes(NOTE_PREFIX, new Uint8Array([...body.slice(0, nAt), 0xcc, ...body.slice(nAt)]));
    expect(() => decodeNote(nonMinimal)).toThrow(/canonical/);
    // and the canonical form itself is accepted
    expect(decodeNote(canonical)).toMatchObject({ kind: 'attestation', n: 1 });
  });

  it('enforces the 32-byte tag limit in UTF-8 bytes', () => {
    expect(() => encodeAttestationNote({ root, n: 1, tag: 'x'.repeat(33) })).toThrow(/32/);
    expect(() => encodeAttestationNote({ root, n: 1, tag: 'é'.repeat(17) })).toThrow(/32/); // 34 bytes
    expect(() => decodeNote(raw({ v: 1, alg: 'sha512', root, n: 1, tag: 'x'.repeat(33) }))).toThrow(/32/);
  });

  it('rejects malformed notes with a reason', () => {
    expect(() => decodeNote(utf8('hello'))).toThrow(/stele1:/);
    expect(() => decodeNote(concatBytes(NOTE_PREFIX, new Uint8Array([0xc1])))).toThrow(/msgpack/);
    expect(() => decodeNote(raw([1, 2]))).toThrow(/map/);
    expect(() => decodeNote(raw({ v: 2, alg: 'sha512', root, n: 1 }))).toThrow(/version/);
    expect(() => decodeNote(raw({ v: 1, alg: 'sha256', root, n: 1 }))).toThrow(/alg/);
    expect(() => decodeNote(raw({ v: 1, alg: 'sha512', root: root.subarray(0, 32), n: 1 }))).toThrow(/root/);
    expect(() => decodeNote(raw({ v: 1, alg: 'sha512', root: 'ab', n: 1 }))).toThrow(/root/);
    expect(() => decodeNote(raw({ v: 1, alg: 'sha512', root, n: 0 }))).toThrow(/n must/);
    expect(() => decodeNote(raw({ v: 1, alg: 'sha512', root, n: 1.5 }))).toThrow(/n must/);
    expect(() => decodeNote(concatBytes(raw({ v: 1, alg: 'sha512', root, n: 1 }), new Uint8Array([0])))).toThrow();
    expect(() => decodeNote(new Uint8Array(1025))).toThrow(/1024/);
  });
});
