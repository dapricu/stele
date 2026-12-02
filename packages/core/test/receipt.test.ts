import { describe, expect, it } from 'vitest';
import { buildReceipts, parseReceipt, prepareAttestation, serializeReceipt, utf8 } from '../src/index.js';

const SIGNER = 'A'.repeat(58);
const TXID = 'B'.repeat(52);

function sample() {
  const prep = prepareAttestation([{ name: 'a.txt', bytes: utf8('a') }]);
  return buildReceipts(prep, { network: 'testnet', txid: TXID, round: 42, signer: SIGNER })[0]!;
}

describe('receipt', () => {
  it('serialises to the documented shape and parses back', () => {
    const r = sample();
    const text = serializeReceipt(r);
    const json = JSON.parse(text);
    expect(Object.keys(json)).toEqual(['protocol', 'v', 'network', 'txid', 'round', 'signer', 'alg', 'file', 'salt', 'merkle']);
    expect(json.salt).toMatch(/^[0-9a-f]{64}$/);
    expect(json.file.hash).toMatch(/^[0-9a-f]{128}$/);
    expect(json.merkle).toEqual({ index: 0, path: [] });
    expect(parseReceipt(text)).toEqual(r);
  });

  it('uses a fresh random salt per file', () => {
    expect(serializeReceipt(sample())).not.toBe(serializeReceipt(sample()));
  });

  it('rejects malformed receipts', () => {
    const good = JSON.parse(serializeReceipt(sample()));
    const bad = (patch: (o: any) => void) => {
      const o = structuredClone(good);
      patch(o);
      return () => parseReceipt(JSON.stringify(o));
    };
    expect(() => parseReceipt('{')).toThrow(/JSON/);
    expect(bad((o) => (o.protocol = 'x'))).toThrow(/protocol/);
    expect(bad((o) => (o.v = 2))).toThrow(/version/);
    expect(bad((o) => (o.network = 'devnet'))).toThrow(/network/);
    expect(bad((o) => (o.txid = 'abc'))).toThrow(/txid/);
    expect(bad((o) => (o.signer = 'abc'))).toThrow(/signer/);
    expect(bad((o) => (o.alg = 'md5'))).toThrow(/alg/);
    expect(bad((o) => (o.salt = 'zz'))).toThrow(/salt/);
    expect(bad((o) => (o.file.hash = o.file.hash.slice(2)))).toThrow(/file.hash/);
    expect(bad((o) => (o.merkle.path = [{ side: 'up', hash: o.file.hash }]))).toThrow(/side/);
    expect(bad((o) => (o.merkle.index = -1))).toThrow(/index/);
  });
});
