import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { run, VERSION, type Io } from '../src/cli.js';
import { COMMANDS } from '../src/help.js';
import { buildCertificate, receiptFromPdf } from '../src/pdf.js';
import { colourEnabled, makeStyle } from '../src/ui.js';

function capture(colour = false): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    out: (l) => stdout.push(l),
    err: (l) => stderr.push(l),
    style: makeStyle(colour),
    errStyle: makeStyle(colour),
    env: {},
  };
}

describe('help and argument handling', () => {
  it('shows the main help with every command, exit 0', async () => {
    for (const argv of [[], ['help'], ['--help'], ['-h']]) {
      const io = capture();
      expect(await run(argv, io)).toBe(0);
      const text = io.stdout.join('\n');
      for (const c of COMMANDS) expect(text).toContain(`${c.name} ${c.args}`.trim());
      expect(text).toContain(VERSION);
    }
  });

  it('shows per-command help via "help <cmd>" and "<cmd> --help"', async () => {
    for (const c of COMMANDS) {
      for (const argv of [['help', c.name], [c.name, '--help']]) {
        const io = capture();
        expect(await run(argv, io)).toBe(0);
        const text = io.stdout.join('\n');
        expect(text).toContain(`stele ${c.name} ${c.args}`.trim());
        for (const o of c.options) expect(text).toContain(o.flag);
      }
    }
  });

  it('prints the version', async () => {
    const io = capture();
    expect(await run(['--version'], io)).toBe(0);
    expect(io.stdout).toEqual([VERSION]);
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('suggests the closest command for typos', async () => {
    const io = capture();
    expect(await run(['verfy', 'x'], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/Did you mean "verify"/);
  });

  it('rejects options that belong to another command', async () => {
    const io = capture();
    expect(await run(['verify', 'x', '--tag', 'y'], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/Unknown option '--tag'.*stele help verify/);
  });

  it('checks the number of file arguments per command', async () => {
    let io = capture();
    expect(await run(['sign'], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/needs a file/);
    io = capture();
    expect(await run(['verify', 'a', 'b'], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/one file or folder at a time/);
    io = capture();
    expect(await run(['keygen', 'oops.txt'], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/takes no file arguments/);
  });

  it('sign accepts several files (and checks them before asking for anything)', async () => {
    const io = capture();
    expect(await run(['sign', 'missing-1.txt', 'missing-2.txt'], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/no such file: missing-1.txt/);
  });

  it('revoke needs --after, and validates it before touching keys or the network', async () => {
    let io = capture();
    expect(await run(['revoke'], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/--after <round>/);
    io = capture();
    expect(await run(['revoke', '--after', 'yesterday'], io)).toBe(2);
    expect(io.stderr.join()).toMatch(/round number or "now"/);
  });

  it('plain output contains no escape codes; coloured output does', async () => {
    const plain = capture(false);
    await run([], plain);
    expect(plain.stdout.join('\n')).not.toMatch(/\x1b\[/);
    const coloured = capture(true);
    await run([], coloured);
    expect(coloured.stdout.join('\n')).toMatch(/\x1b\[/);
  });

  it('honours NO_COLOR and FORCE_COLOR', () => {
    expect(colourEnabled({ isTTY: true }, {})).toBe(true);
    expect(colourEnabled({ isTTY: false }, {})).toBe(false);
    expect(colourEnabled({ isTTY: true }, { NO_COLOR: '1' })).toBe(false);
    expect(colourEnabled({ isTTY: false }, { FORCE_COLOR: '1' })).toBe(true);
    expect(colourEnabled({ isTTY: true }, { TERM: 'dumb' })).toBe(false);
  });
});

describe('PDF certificate', () => {
  const receiptJson = JSON.stringify({ protocol: 'stele', v: 1, note: 'test only' }, null, 2) + '\n';
  const base = {
    fileSize: 1234,
    fileHashHex: 'ab'.repeat(64),
    receiptJson,
    signer: 'A'.repeat(58),
    round: 69831817,
    timestamp: new Date('2026-12-02T17:43:50Z'),
    txid: 'T'.repeat(52),
    networkLabel: 'Algorand Testnet',
    explorerUrl: 'https://lora.algokit.io/testnet/transaction/' + 'T'.repeat(52),
    nodes: 1,
    generatedAt: new Date('2026-12-02T18:00:00Z'),
    version: '0.1.0',
  };

  it('is a PDF that carries the receipt, byte for byte', async () => {
    const pdf = await buildCertificate({ ...base, fileName: 'thesis.pdf', receiptFileName: 'thesis.pdf.stele.json', tag: 'paper' });
    expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe('%PDF-');
    expect(await receiptFromPdf(pdf)).toBe(receiptJson);
  });

  it('copes with names the standard PDF fonts cannot draw, and with rekeyed accounts', async () => {
    const pdf = await buildCertificate({
      ...base,
      fileName: '数据 — résumé ✓ '.repeat(6) + '.csv',
      receiptFileName: '数据.csv.stele.json',
      authorizer: 'B'.repeat(58),
    });
    expect(await receiptFromPdf(pdf)).toBe(receiptJson);
  });

  it('returns undefined for a PDF without a Stele receipt', async () => {
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    doc.addPage();
    expect(await receiptFromPdf(await doc.save())).toBeUndefined();
  });

  it('reads the version from package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(VERSION).toBe(pkg.version);
  });
});
