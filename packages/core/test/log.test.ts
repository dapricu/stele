import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  decodeNote,
  encodeLogNote,
  fingerprint,
  fromHex,
  logNoteSearchPrefix,
  logRoots,
  parseLogChain,
  serializeLogChain,
  toHex,
  utf8,
  type LogChain,
} from '../src/index.js';

const vector = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'test-vectors', 'vectors.json'), 'utf8')).log;
const chain: LogChain = {
  v: 1,
  network: 'testnet',
  signer: 'A'.repeat(58),
  id: fromHex(vector.id),
  file: { name: 'days.txt' },
  anchors: vector.anchors.map((a: any) => ({ seq: a.seq, txid: 'B'.repeat(52), round: a.seq, size: a.size, hash: fromHex(a.hash), salt: fromHex(a.salt) })),
};

describe('log vectors', () => {
  it('roots and notes match the independent generator', () => {
    const roots = logRoots(chain);
    vector.anchors.forEach((a: any, i: number) => {
      expect(toHex(fingerprint(utf8(vector.text).subarray(0, a.size)))).toBe(a.hash);
      expect(toHex(roots[i]!)).toBe(a.root);
      const note = encodeLogNote({ log: chain.id, root: roots[i]!, seq: a.seq });
      expect(toHex(note)).toBe(a.note);
      expect(decodeNote(note)).toMatchObject({ kind: 'log', seq: a.seq });
      const prefix = logNoteSearchPrefix(chain.id);
      expect(toHex(note.subarray(0, prefix.length))).toBe(toHex(prefix));
    });
  });

  it('every field of every earlier anchor changes the later roots', () => {
    const last = toHex(logRoots(chain).at(-1)!);
    const change = (f: (c: LogChain) => void) => {
      const c = structuredClone(chain);
      f(c);
      return toHex(logRoots(c).at(-1)!);
    };
    expect(change(() => {})).toBe(last);
    for (const f of [
      (c: LogChain) => (c.id[0]! ^= 1),
      (c: LogChain) => (c.anchors[0]!.size = 5),
      (c: LogChain) => (c.anchors[0]!.hash[0]! ^= 1),
      (c: LogChain) => (c.anchors[0]!.salt[0]! ^= 1),
      (c: LogChain) => c.anchors.splice(0, 1),
    ]) {
      expect(change(f as (c: LogChain) => void)).not.toBe(last);
    }
  });
});

describe('log notes and files', () => {
  it('only canonical notes with sensible values are read', () => {
    const root = new Uint8Array(64);
    expect(() => encodeLogNote({ log: chain.id, root, seq: 0 })).toThrow(/seq/);
    expect(() => encodeLogNote({ log: new Uint8Array(31), root, seq: 1 })).toThrow(/log must be/);
    const note = encodeLogNote({ log: chain.id, root, seq: 1 });
    const longer = new Uint8Array([...note.subarray(0, -3), 0xcc, 1, 0xa1, 0x76, 1]);
    expect(() => decodeNote(longer)).toThrow();
    expect(() => decodeNote(note.subarray(0, -1))).toThrow();
  });

  it('round-trips, and refuses gaps, shrinking sizes and malformed fields', () => {
    const text = serializeLogChain(chain);
    expect(parseLogChain(text)).toEqual(chain);
    const bad = (f: (o: any) => void) => {
      const o = JSON.parse(text);
      f(o);
      return () => parseLogChain(JSON.stringify(o));
    };
    expect(bad(() => {})).not.toThrow();
    expect(bad((o) => (o.anchors = []))).toThrow(/non-empty/);
    expect(bad((o) => o.anchors.splice(1, 1))).toThrow(/without gaps/);
    expect(bad((o) => (o.anchors[1].size = 1))).toThrow(/never smaller/);
    expect(bad((o) => (o.network = 'toString'))).toThrow(/unknown network/);
    expect(bad((o) => (o.id = 'AB'.repeat(32)))).toThrow(/lowercase hex/);
    expect(bad((o) => (o.anchors[0].txid = 'x'))).toThrow(/txid/);
    expect(bad((o) => (o['stele-log'] = 2))).toThrow(/version/);
    expect(() => parseLogChain('{"protocol":"stele"}')).toThrow(/not a Stele log/);
  });
});
