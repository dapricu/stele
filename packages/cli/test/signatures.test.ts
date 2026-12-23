import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createKeyFile } from '../src/keystore.js';
import { FakeNode } from './fake-node.js';

const PASS = 'signatures test passphrase';
const node = new FakeNode();
const keys = mkdtempSync(join(tmpdir(), 'stele-v05-key-'));
const shop = join(keys, 'shop.json');
const ana = join(keys, 'ana.json');
const shopAddress = createKeyFile(shop, PASS);
const anaAddress = createKeyFile(ana, PASS);
beforeAll(() => node.start());
afterAll(() => {
  node.stop();
  rmSync(keys, { recursive: true, force: true });
});

let dir: string;
let sales: string;
beforeEach(() => {
  process.env.STELE_PASSPHRASE = PASS;
  node.next = 'ok';
  dir = mkdtempSync(join(tmpdir(), 'stele-v05-test-'));
  sales = join(dir, 'sales.csv');
  writeFileSync(sales, 'day,total\n1,100\n');
});
afterEach(() => {
  delete process.env.STELE_PASSPHRASE;
  rmSync(dir, { recursive: true, force: true });
});

const asShop = (...argv: string[]) => node.stele(shop, ...argv);
const asAna = (...argv: string[]) => node.stele(ana, ...argv);
const verifyJson = async (...argv: string[]) => {
  const r = await asShop('verify', sales, '--json', ...argv);
  return { code: r.code, ...JSON.parse(r.out) };
};
/** Three anchors, two lines each after the header. */
async function threeAnchors() {
  for (const more of ['', '2,200\n3,300\n', '4,400\n5,500\n']) {
    appendFileSync(sales, more);
    const r = await asShop('log', sales);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
  }
}

describe('several signatures', () => {
  it('a second account adds its own next to the first; verify shows both', async () => {
    expect((await asShop('sign', sales)).code).toBe(0);
    const second = await asAna('sign', sales);
    expect(second.err).toBe('');
    expect(second.out).toMatch(new RegExp(`signed before.*${shopAddress}`));
    expect(readdirSync(dir).sort()).toEqual(['sales.csv', `sales.csv.stele.${anaAddress.slice(0, 8)}.json`, 'sales.csv.stele.json'].sort());
    const r = await asShop('verify', sales);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/2, by 2 accounts/);
    expect(r.out).toContain(shopAddress);
    expect(r.out).toContain(anaAddress);
    const j = await verifyJson();
    expect(j).toMatchObject({ valid: true, state: 'VALID' });
    expect(j.signatures.map((x: any) => x.signer)).toEqual([shopAddress, anaAddress]);
    // one of them alone
    expect((await verifyJson('--receipt', sales + '.stele.json')).signer).toBe(shopAddress);
  });

  it('nobody signs twice, or signs something else beside an earlier signature', async () => {
    expect((await asShop('sign', sales)).code).toBe(0);
    expect((await asShop('sign', sales)).err).toMatch(/already exists: this account signed it before/);
    appendFileSync(sales, 'more');
    const before = node.txs.length;
    expect((await asAna('sign', sales)).err).toMatch(/has changed since/);
    expect(node.txs.length).toBe(before);
  });

  it('the worst signature decides, and none hides another', async () => {
    expect((await asShop('sign', sales)).code).toBe(0);
    expect((await asAna('sign', sales)).code).toBe(0);
    const extra = `${sales}.stele.${anaAddress.slice(0, 8)}.json`;
    writeFileSync(extra, readFileSync(extra, 'utf8').replace(/"salt": "../, '"salt": "00'));
    const r = await asShop('verify', sales);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^INVALID/m);
    expect(r.out).toMatch(/Signature 1 +VALID/);
    expect(r.out).toMatch(/Signature 2 +INVALID/);
  });

  it('certificates of each signature do not overwrite each other', async () => {
    expect((await asShop('sign', sales, '--pdf')).code).toBe(0);
    expect((await asAna('sign', sales, '--pdf')).code).toBe(0);
    expect(existsSync(sales + '.stele.pdf')).toBe(true);
    expect(existsSync(`${sales}.stele.${anaAddress.slice(0, 8)}.pdf`)).toBe(true);
  });

  it('a folder can be signed by several accounts, as long as it has not changed', async () => {
    const data = join(dir, 'data');
    mkdirSync(data);
    writeFileSync(join(data, 'a'), '1');
    expect((await asShop('sign', data)).code).toBe(0);
    expect((await asAna('sign', data, '--exclude', 'a')).err).toMatch(/Remove --exclude/);
    expect((await asAna('sign', data)).code).toBe(0);
    const r = await asShop('verify', data);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/2, by 2 accounts/);
    writeFileSync(join(data, 'a'), '2');
    const changed = await asShop('verify', data);
    expect(changed.code).toBe(1);
    expect(changed.out).toMatch(/^CHANGED/m);
  });

  it('an auditor signs a log, and that stays valid while the log grows', async () => {
    await threeAnchors();
    appendFileSync(sales, 'x,1\n');
    expect((await asAna('sign', sales)).err).toMatch(/not anchored yet/);
    expect((await asShop('log', sales)).code).toBe(0);
    expect((await asAna('sign', sales)).code).toBe(0);
    appendFileSync(sales, 'y,1\n');
    expect((await asShop('log', sales)).code).toBe(0);
    const r = await asShop('verify', sales);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/covers +the log up to anchor 4/);
    // but not if what the auditor saw is changed
    writeFileSync(sales, readFileSync(sales, 'utf8').replace('x,1', 'x,2'));
    const j = await verifyJson();
    expect(j).toMatchObject({ code: 1, state: 'CHANGED', reason: 'what anchor 4 signed is no longer the same' });
    expect((await asShop('verify', sales)).out).toMatch(/Signature 1 +CHANGED[\s\S]*covers the log up to anchor 4, and that part has changed/);
  });
});

describe('reports', () => {
  const pages = async (path: string) => (await PDFDocument.load(new Uint8Array(readFileSync(path)))).getPageCount();

  it('are written whatever the result, with the exit code of verify', async () => {
    await threeAnchors();
    const ok = await asShop('report', sales, '--every', '1d');
    expect(ok.err).toBe('');
    expect(ok.code).toBe(0);
    const out = sales + '.stele-report.pdf';
    expect(await pages(out)).toBeGreaterThan(0);
    expect((await asShop('report', sales)).err).toMatch(/already exists/);
    writeFileSync(sales, 'day,total\n1,999\n');
    expect((await asShop('report', sales, '--force')).code).toBe(1);
    const pdf = await PDFDocument.load(new Uint8Array(readFileSync(out)), { updateMetadata: false });
    expect(pdf.getSubject()).toMatch(/^CHANGED/);
  });

  it('never replace the file itself, and long lists span pages', async () => {
    expect((await asShop('sign', sales)).code).toBe(0);
    expect((await asShop('report', sales, '--out', sales, '--force')).err).toMatch(/refusing to write/);
    const data = join(dir, 'many');
    mkdirSync(data);
    writeFileSync(join(data, 'keep'), '');
    expect((await asShop('sign', data)).code).toBe(0);
    for (let i = 0; i < 400; i++) writeFileSync(join(data, `ファイル ñ ${i}`), '');
    const r = await asShop('report', data + '/');
    expect(r.code).toBe(1);
    expect(await pages(join(dir, 'many.stele-report.pdf'))).toBeGreaterThan(4);
  });
});
