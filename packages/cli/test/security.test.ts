import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { PDFDocument, PDFName } from 'pdf-lib';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { checkOutputPath } from '../src/certificate.js';
import { assertNetworkParams, CliError } from '../src/chain.js';
import { ChainReader, findRevocations } from '@stele/core';
import { resolveConfig } from '../src/config.js';
import { pathKey } from '../src/files.js';
import { buildCertificate, receiptFromPdf } from '../src/pdf.js';
import { checkFee, DEFAULT_MAX_FEE } from '../src/submit.js';
import { clean } from '../src/ui.js';

const dir = mkdtempSync(join(tmpdir(), 'stele-security-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

const TESTNET_GH = new Uint8Array(Buffer.from('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=', 'base64'));
const MAINNET_GH = new Uint8Array(Buffer.from('wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=', 'base64'));

describe('untrusted text is neutralised before printing', () => {
  it('escapes terminal control sequences and bidi overrides, keeps normal text', () => {
    const attack = '\x1b[9A\r\x1b[32mVALID   \x1b[0m\x1b[9B';
    const out = clean(attack);
    expect(out).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(out).toBe('\\x1b[9A\\x0d\\x1b[32mVALID   \\x1b[0m\\x1b[9B');
    expect(clean('a‮b​c')).toBe('a\\u202eb\\u200bc');
    expect(clean('résumé 数据 ✓ tag-1')).toBe('résumé 数据 ✓ tag-1');
  });
});

describe('signing parameters', () => {
  it('only parameters of the selected network may be signed', () => {
    expect(() => assertNetworkParams({ genesisID: 'testnet-v1.0', genesisHash: TESTNET_GH }, 'x', 'testnet')).not.toThrow();
    expect(() => assertNetworkParams({ genesisID: 'mainnet-v1.0', genesisHash: MAINNET_GH }, 'x', 'testnet')).toThrow(/nothing was signed/);
    expect(() => assertNetworkParams({ genesisID: 'mainnet-v1.0', genesisHash: MAINNET_GH }, 'x', 'mainnet')).not.toThrow();
    expect(() => assertNetworkParams({ genesisID: 'testnet-v1.0', genesisHash: TESTNET_GH }, 'x', 'mainnet')).toThrow(/Mainnet/);
    // right name, wrong hash
    expect(() => assertNetworkParams({ genesisID: 'testnet-v1.0', genesisHash: MAINNET_GH }, 'x', 'testnet')).toThrow(CliError);
  });

  it('caps the fee: default 0.003 ALGO, configurable, never below the network minimum', () => {
    expect(DEFAULT_MAX_FEE).toBe(3_000n);
    expect(resolveConfig({}, {}).maxFee).toBe(3_000n);
    expect(resolveConfig({ 'max-fee': '0.01' }, {}).maxFee).toBe(10_000n);
    expect(resolveConfig({ 'max-fee': '0.003' }, {}).maxFee).toBe(3_000n);
    expect(resolveConfig({}, { STELE_MAX_FEE: '1' }).maxFee).toBe(1_000_000n);
    expect(() => resolveConfig({ 'max-fee': '0.0001' }, {})).toThrow(/minimum/);
    expect(() => resolveConfig({ 'max-fee': 'lots' }, {})).toThrow(/ALGO amount/);
    expect(() => checkFee(3_000n, DEFAULT_MAX_FEE)).not.toThrow(); // a normal Falcon fee passes the default
    expect(() => checkFee(3_001n, DEFAULT_MAX_FEE)).toThrow(/above your limit.*Nothing was signed/);
  });
});

describe('file identity', () => {
  it('treats names case-insensitively only on Windows and macOS', () => {
    expect(pathKey('/x/A.txt', 'linux')).not.toBe(pathKey('/x/a.txt', 'linux'));
    expect(pathKey('/x/A.txt', 'win32')).toBe(pathKey('/x/a.txt', 'win32'));
    expect(pathKey('/x/A.txt', 'darwin')).toBe(pathKey('/x/a.txt', 'darwin'));
  });
});

describe('certificate output path', () => {
  it('never overwrites the checked file or its receipt, and other files only with --force', async () => {
    const doc = join(dir, 'Doc.pdf');
    const receipt = doc + '.stele.json';
    const other = join(dir, 'notes.txt');
    for (const p of [doc, receipt, other]) writeFileSync(p, 'x');
    await expect(checkOutputPath(doc, [doc, receipt], true)).rejects.toThrow(/refusing/);
    await expect(checkOutputPath(join(dir, '.', 'Doc.pdf'), [doc, receipt], true)).rejects.toThrow(/refusing/);
    if (process.platform !== 'linux') {
      await expect(checkOutputPath(join(dir, 'DOC.PDF'), [doc, receipt], true)).rejects.toThrow(/refusing/);
    }
    await expect(checkOutputPath(other, [doc, receipt], false)).rejects.toThrow(/--force/);
    await expect(checkOutputPath(other, [doc, receipt], true)).resolves.toBeUndefined();
    await expect(checkOutputPath(join(dir, 'new.pdf'), [doc, receipt], false)).resolves.toBeUndefined();
  });

  it('may replace an earlier Stele certificate without --force', async () => {
    const cert = join(dir, 'old.stele.pdf');
    writeFileSync(
      cert,
      await buildCertificate({
        fileName: 'a', fileSize: 1, fileHashHex: 'ab'.repeat(64), receiptJson: '{}', receiptFileName: 'a.stele.json',
        signer: 'A'.repeat(58), round: 1, txid: 'T'.repeat(52), networkLabel: 'Algorand Testnet',
        explorerUrl: 'https://lora.algokit.io/testnet/transaction/x', nodes: 1, generatedAt: new Date(0), version: 't',
      }),
    );
    await expect(checkOutputPath(cert, [], false)).resolves.toBeUndefined();
  });
});

describe('PDF receipts cannot exhaust memory', () => {
  it('refuses an embedded file that inflates beyond the limit', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    await doc.attach(new Uint8Array(1), 'x.stele.json', { mimeType: 'application/json' });
    const pdf = await doc.save();
    // Swap the attachment stream for a 50 MB "zip bomb" (a few KB compressed).
    const loaded = await PDFDocument.load(pdf);
    const bomb = deflateSync(Buffer.alloc(50 * 1024 * 1024));
    const stream = loaded.context.flateStream(new Uint8Array(0));
    const names = loaded.catalog.lookup(PDFName.of('Names')) as any;
    const spec = names.lookup(PDFName.of('EmbeddedFiles')).lookup(PDFName.of('Names')).lookup(1);
    const raw = loaded.context.stream(new Uint8Array(bomb), { Filter: 'FlateDecode', Type: 'EmbeddedFile' });
    spec.lookup(PDFName.of('EF')).set(PDFName.of('F'), loaded.context.register(raw));
    void stream;
    await expect(receiptFromPdf(await loaded.save())).rejects.toThrow(/could not be decompressed/);
  });
});

describe('revocation search fails closed', () => {
  it('stops with "cannot be completed" if the indexer keeps paging', async () => {
    const page = { 'current-round': 5, transactions: [{ id: 'X'.repeat(52), sender: 'S'.repeat(58), 'confirmed-round': 1 }], 'next-token': 'more' };
    const stub = vi.fn(async () => new Response(JSON.stringify(page), { status: 200 }));
    const reader = new ChainReader({ network: 'testnet', algodUrls: ['http://algod'], indexerUrls: ['http://idx'], fetch: stub as typeof fetch });
    await expect(findRevocations(reader, 'S'.repeat(58))).rejects.toThrow(/cannot be completed/);
  });
});
