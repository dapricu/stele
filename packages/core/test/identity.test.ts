import { encode } from '@msgpack/msgpack';
import { describe, expect, it, vi } from 'vitest';
import {
  NOTE_PREFIX,
  concatBytes,
  confirmDns,
  confirmOrcid,
  confirmWeb,
  decodeNote,
  encodeIdentityNote,
  identityLabel,
  orcidChecksumValid,
  parseIdentity,
} from '../src/index.js';

const ADDR = 'CLRE2GD33YCQAWGAFEZLDKRCF6ZODHLWIOJN6FUUEAQH6LLLKZDN5PFNEA';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('identity identifiers', () => {
  it('validates ORCID check digits (ISO 7064 MOD 11-2)', () => {
    expect(orcidChecksumValid('0000-0002-1825-0097')).toBe(true); // ORCID's documented example
    expect(orcidChecksumValid('0000-0002-1694-233X')).toBe(true); // check digit X
    expect(orcidChecksumValid('0000-0002-1825-0098')).toBe(false);
  });

  it('parses and canonicalises identities', () => {
    expect(parseIdentity('orcid:0000-0002-1825-0097')).toEqual({ kind: 'orcid', value: '0000-0002-1825-0097', id: 'orcid:0000-0002-1825-0097' });
    expect(parseIdentity('ORCID:https://orcid.org/0000-0002-1694-233x').id).toBe('orcid:0000-0002-1694-233X');
    expect(parseIdentity('dns:Lab.Example.ORG.').id).toBe('dns:lab.example.org');
    expect(parseIdentity('web:example.org').kind).toBe('web');
    expect(identityLabel(parseIdentity('orcid:0000-0002-1825-0097'))).toBe('ORCID 0000-0002-1825-0097');
  });

  it('rejects malformed identities with a reason', () => {
    expect(() => parseIdentity('0000-0002-1825-0097')).toThrow(/orcid:/);
    expect(() => parseIdentity('orcid:0000-0002-1825-0098')).toThrow(/check digit/);
    expect(() => parseIdentity('orcid:1234')).toThrow(/not an ORCID/);
    expect(() => parseIdentity('dns:localhost')).toThrow(/domain/);
    expect(() => parseIdentity('dns:-bad.example.org')).toThrow(/domain/);
    expect(() => parseIdentity('web:192.168.1.1')).toThrow(/domain/);
    expect(() => parseIdentity('twitter:someone')).toThrow(/unknown identity type/);
  });
});

describe('identity notes', () => {
  it('round-trip canonically', () => {
    for (const action of ['link', 'unlink'] as const) {
      const note = encodeIdentityNote(action, 'orcid:0000-0002-1825-0097');
      expect(decodeNote(note)).toEqual({ kind: action, v: 1, id: 'orcid:0000-0002-1825-0097' });
    }
  });
  it('only accept the canonical identity string and encoding', () => {
    expect(() => encodeIdentityNote('link', 'dns:Example.org')).toThrow(/canonically as "dns:example.org"/);
    const nonCanonicalId = concatBytes(NOTE_PREFIX, encode({ link: 'dns:Example.org', v: 1 }, { sortKeys: true }));
    expect(() => decodeNote(nonCanonicalId)).toThrow(/link/);
    const wrongOrder = concatBytes(NOTE_PREFIX, encode({ v: 1, link: 'dns:example.org' }));
    expect(() => decodeNote(wrongOrder)).toThrow(/canonical/);
    const badOrcid = concatBytes(NOTE_PREFIX, encode({ link: 'orcid:0000-0002-1825-0098', v: 1 }, { sortKeys: true }));
    expect(() => decodeNote(badOrcid)).toThrow(/check digit/);
  });
});

describe('confirming the other direction', () => {
  it('ORCID: confirmed when a website link or the biography lists the address, with the date it was added', async () => {
    const record = {
      'researcher-urls': {
        'researcher-url': [
          { 'url-name': 'Homepage', url: { value: 'https://example.org' }, 'created-date': { value: 1_600_000_000_000 } },
          { 'url-name': 'Stele signing address', url: { value: `https://lora.algokit.io/testnet/account/${ADDR}` }, 'created-date': { value: 1_790_000_000_000 } },
        ],
      },
      biography: { content: 'Researcher.' },
    };
    const f = vi.fn(async () => json(record));
    const r = await confirmOrcid('0000-0002-1825-0097', ADDR, { fetch: f as typeof fetch });
    expect(r).toMatchObject({ status: 'confirmed', since: new Date(1_790_000_000_000) });
    expect(r.detail).toMatch(/Stele signing address/);
    expect(String((f.mock.calls as unknown as [string][])[0]![0])).toBe('https://pub.orcid.org/v3.0/0000-0002-1825-0097/person');

    const bio = await confirmOrcid('0000-0002-1825-0097', ADDR, {
      fetch: (async () => json({ biography: { content: `My Stele address is ${ADDR}.`, 'created-date': { value: 1 } } })) as typeof fetch,
    });
    expect(bio).toMatchObject({ status: 'confirmed', detail: expect.stringMatching(/biography/) });
  });

  it('ORCID: not confirmed when the record does not list the address, or does not exist', async () => {
    const other = await confirmOrcid('0000-0002-1825-0097', ADDR, { fetch: (async () => json({ 'researcher-urls': {} })) as typeof fetch });
    expect(other.status).toBe('not-confirmed');
    const missing = await confirmOrcid('0000-0002-1825-0097', ADDR, { fetch: (async () => json({}, 404)) as typeof fetch });
    expect(missing).toMatchObject({ status: 'not-confirmed', detail: expect.stringMatching(/does not exist/) });
  });

  it('DNS: TXT record at _stele.<domain>', async () => {
    const resolveTxt = vi.fn(async () => [['v=spf1 -all'], ['stele-address=', ADDR]]);
    expect(await confirmDns('example.org', ADDR, { resolveTxt })).toMatchObject({ status: 'confirmed' });
    expect(resolveTxt).toHaveBeenCalledWith('_stele.example.org');
    expect((await confirmDns('example.org', 'B'.repeat(58), { resolveTxt })).status).toBe('not-confirmed');
    const nx = async () => {
      throw Object.assign(new Error('nope'), { code: 'ENOTFOUND' });
    };
    expect((await confirmDns('example.org', ADDR, { resolveTxt: nx })).status).toBe('not-confirmed');
    expect((await confirmDns('example.org', ADDR, {})).status).toBe('unavailable');
  });

  it('web: /.well-known/stele.json, fetched without following redirects', async () => {
    const f = vi.fn(async () => json({ stele: 1, addresses: [{ address: ADDR }] }));
    expect(await confirmWeb('example.org', ADDR, { fetch: f as typeof fetch })).toMatchObject({ status: 'confirmed' });
    const call = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(call[0]).toBe('https://example.org/.well-known/stele.json');
    expect(call[1].redirect).toBe('error');
    const list = await confirmWeb('example.org', ADDR, { fetch: (async () => json({ stele: 1, addresses: ['X'] })) as typeof fetch });
    expect(list.status).toBe('not-confirmed');
  });
});
