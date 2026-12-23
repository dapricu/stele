import { existsSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage, type RGB } from 'pdf-lib';
import { identityLabel, toHex, type IdentityStatus } from '@stele/core';
import { CliError, NETWORK_LABEL } from './chain.js';
import { checkTarget, logOutcome, renamedFrom, signatureOutcome, targetOutcome, unexpected, type Outcome, type State, type TargetCheck, type TargetOptions } from './check.js';
import type { Config } from './config.js';
import { isSteleProof, pathKey } from './files.js';
import { fmtDuration, type LogCheck } from './logfile.js';
import { A4, ACCENT, INK, M, MUTED, OK, RULE, WHITE, fmtDate, safe, spaced, spacedWidth, wrap } from './pdf.js';
import { clean, plural, row, status, type Style } from './ui.js';
import { describeContents } from './verify.js';

export const REPORT_SUFFIX = '.stele-report.pdf';

export interface ReportOptions extends Omit<TargetOptions, 'note'> {
  out?: string;
  force?: boolean;
  version: string;
  log: (line: string) => void;
  style: Style;
}

/**
 * Check a file or folder and write what was found as a PDF, for people who do
 * not use a terminal. Unlike a certificate it is written whatever the result:
 * a report that something changed is the one that matters most.
 */
export async function reportCommand(path: string, cfg: Config, opts: ReportOptions): Promise<number> {
  const { log, style: s } = opts;
  const out = opts.out ?? path.replace(/[\\/]+$/, '') + REPORT_SUFFIX;
  if (opts.out === undefined && basename(resolve(path)) !== basename(path.replace(/[\\/]+$/, ''))) {
    throw new CliError('say where to write the report: --out <path>');
  }
  if (existsSync(out)) {
    // The original is somebody's evidence; an old report may be, too.
    const real = (p: string) => pathKey(existsSync(p) ? realpathSync(p) : p);
    const mine = [path, opts.receipt, opts.manifest, cfg.keyFile].filter((p): p is string => p !== undefined);
    if (mine.some((p) => real(p) === real(out)) || isSteleProof(basename(out))) throw new CliError(`refusing to write the report over ${out}`);
    if (!statSync(out).isFile()) throw new CliError(`${out} exists and is not a file`);
    if (!opts.force) throw new CliError(`${out} already exists. Use --out to write somewhere else, or --force to replace it.`);
  }
  const t = await checkTarget(path, cfg, { ...opts, note: (line) => log(s.dim(line)) });
  const result = targetOutcome(t);
  writeFileSync(out, await buildReport(t, result, { generatedAt: new Date(), version: opts.version }), { flag: opts.force ? 'w' : 'wx' });
  log(`${status(s, result.state === 'VALID', result.state)}  ${s.bold(clean(path))}`);
  if (result.reason) log(row(s, 'reason', s.red(clean(result.reason))));
  log(row(s, 'report', clean(out)));
  return result.code;
}

const BAD = rgb(0.7, 0.13, 0.13);
const WARN = rgb(0.62, 0.4, 0.02);
const COLOURS: Record<State, RGB> = { VALID: OK, INVALID: BAD, CHANGED: BAD, INCOMPLETE: BAD, UNEXPECTED: BAD, 'NOT CHECKED': WARN, REVOKED: WARN };

/** Rows printed per list; the terminal's --json has everything. */
const MAX_NAMES = 300;
const MAX_ANCHORS = 1000;

/** Writes down the page and starts a new one when it runs out. */
class Writer {
  page!: PDFPage;
  y = 0;
  readonly width = A4.w - 2 * M;

  constructor(
    readonly doc: PDFDocument,
    readonly sans: PDFFont,
    readonly bold: PDFFont,
    readonly mono: PDFFont,
  ) {
    this.newPage();
  }

  newPage(): void {
    this.page = this.doc.addPage([A4.w, A4.h]);
    this.y = A4.h - M;
  }

  /** Make sure `height` fits on this page. */
  need(height: number): void {
    if (this.y - height < 84) this.newPage();
  }

  text(t: string, o: { font?: PDFFont; size?: number; color?: RGB; x?: number; gap?: number } = {}): void {
    const font = o.font ?? this.sans;
    const size = o.size ?? 10;
    const x = o.x ?? 0;
    for (const line of wrap(safe(font, clean(t)), font, size, this.width - x)) {
      this.need(size + 4);
      this.page.drawText(line, { x: M + x, y: this.y, font, size, color: o.color ?? INK });
      this.y -= size + 4;
    }
    this.y -= o.gap ?? 0;
  }

  heading(t: string): void {
    this.need(70);
    this.y -= 14;
    this.page.drawLine({ start: { x: M, y: this.y + 16 }, end: { x: A4.w - M, y: this.y + 16 }, thickness: 0.8, color: RULE });
    this.y -= 4;
    this.text(t, { font: this.bold, size: 12.5, gap: 5 });
  }

  /** Label on the left, value on the right. */
  field(label: string, value: string, o: { font?: PDFFont; color?: RGB; size?: number } = {}): void {
    this.need(16);
    this.page.drawText(safe(this.sans, label), { x: M, y: this.y, font: this.sans, size: 9, color: MUTED });
    this.text(value, { x: 104, size: o.size ?? 9.5, ...(o.font ? { font: o.font } : {}), ...(o.color ? { color: o.color } : {}), gap: 3 });
  }
}

export async function buildReport(t: TargetCheck, result: Outcome, meta: { generatedAt: Date; version: string }): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const w = new Writer(doc, await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold), await doc.embedFont(StandardFonts.Courier));
  const name = basename(resolve(t.path));
  const networks = [...new Set([...t.signatures.flatMap((x) => (x.v?.network ? [x.v.network] : [])), ...(t.log?.chain ? [t.log.chain.network] : [])])];

  spaced(w.page, 'STELE', M, w.y, w.bold, 11, ACCENT, 3);
  const right = 'VERIFICATION REPORT';
  spaced(w.page, right, A4.w - M - spacedWidth(right, w.sans, 8, 1.6), w.y + 1, w.sans, 8, MUTED, 1.6);
  w.y -= 14;
  w.page.drawLine({ start: { x: M, y: w.y }, end: { x: A4.w - M, y: w.y }, thickness: 0.8, color: RULE });
  w.y -= 34;
  w.text(name, { font: w.bold, size: 20, gap: 4 });

  const pillW = spacedWidth(result.state, w.bold, 9, 1.2) + 20;
  w.page.drawRectangle({ x: M, y: w.y - 5, width: pillW, height: 19, color: COLOURS[result.state] });
  spaced(w.page, result.state, M + 10, w.y, w.bold, 9, WHITE, 1.2);
  w.page.drawText(safe(w.sans, `Checked on ${fmtDate(meta.generatedAt)}${networks.length ? ` against ${networks.map((n) => NETWORK_LABEL[n]).join(' and ')}` : ''}`), {
    x: M + pillW + 10, y: w.y, font: w.sans, size: 9, color: MUTED,
  });
  w.y -= 30;
  w.text(summary(t, result), { size: 11.5, gap: 4 });
  if (networks.includes('testnet')) w.text('Testnet is a test network: use Mainnet for anything that matters.', { size: 9, color: WARN, gap: 2 });

  if (t.expected) {
    w.heading('What was expected');
    const surprise = unexpected(t);
    w.field('Result', surprise ? 'Not met' : result.state === 'NOT CHECKED' ? 'Not checked' : 'Met', { font: w.bold, color: surprise ? BAD : result.state === 'NOT CHECKED' ? WARN : OK });
    if (surprise) w.field('Reason', surprise, { color: BAD });
    for (const a of t.expected.signers) w.field('Signed by', a, { font: w.mono, size: 8.5 });
    if (t.expected.logId) w.field('Log id', t.expected.logId, { font: w.mono, size: 8.5 });
  }
  if (t.kind === 'folder') folderSection(w, t);
  if (t.log) logSection(w, t.log);
  if (t.signatures.length > 0) signaturesSection(w, t);
  if (t.log?.online) anchorsSection(w, t.log);

  w.heading('What this does and does not say');
  for (const line of [
    'A valid signature shows that this content existed no later than the time given, that the account shown signed it, and that it has not changed since.',
    'It does not show that the content is true or complete, or that something was never left out before signing.',
    ...(t.log ? ['In a log, only what was anchored is covered. Changes made before an anchor, or entries never written, cannot be seen.'] : []),
    'An account belongs to a person or organisation only where an identity is shown as confirmed.',
    'This is not a qualified electronic signature or timestamp (eIDAS).',
  ]) {
    w.text(`-  ${line}`, { size: 9, gap: 2 });
  }
  w.heading('How to repeat this check');
  w.text('This report is a summary, not the proof: a PDF like this can be edited. The proof is the original content with the files Stele wrote next to it. Anyone can repeat the check, without an account or a key:', { size: 9, gap: 4 });
  w.text('npm install --global stele-cli', { font: w.mono, size: 9 });
  w.text(`stele verify "${name}"`, { font: w.mono, size: 9, gap: 2 });

  const pages = doc.getPages();
  pages.forEach((p, i) => {
    p.drawLine({ start: { x: M, y: 64 }, end: { x: A4.w - M, y: 64 }, thickness: 0.8, color: RULE });
    p.drawText(safe(w.sans, `Generated by stele ${meta.version} · ${fmtDate(meta.generatedAt)}`), { x: M, y: 50, font: w.sans, size: 7.5, color: MUTED });
    const n = `Page ${i + 1} of ${pages.length}`;
    p.drawText(n, { x: A4.w - M - w.sans.widthOfTextAtSize(n, 7.5), y: 50, font: w.sans, size: 7.5, color: MUTED });
  });
  doc.setTitle(`Stele report — ${name}`);
  doc.setSubject(`${result.state}: verification of ${name}`);
  doc.setCreator(`stele ${meta.version}`);
  doc.setProducer(`stele ${meta.version} (pdf-lib)`);
  doc.setCreationDate(meta.generatedAt);
  doc.setModificationDate(meta.generatedAt);
  return doc.save();
}

function summary(t: TargetCheck, result: Outcome): string {
  const it = t.kind === 'folder' ? 'folder' : t.log ? 'log' : 'file';
  switch (result.state) {
    case 'VALID':
      return t.log
        ? `Everything anchored in this log is as it was signed${t.log.online?.completenessCheck === 'checked' ? ', and no anchor is missing from this copy' : ''}.`
        : `This ${it} is exactly as it was signed.`;
    case 'REVOKED':
      return `This ${it} is as it was signed, but ${result.reason}. Treat it as no longer endorsed.`;
    case 'NOT CHECKED':
      return `The check could not be completed, so this report draws no conclusion. ${result.reason ?? ''}`;
    case 'CHANGED':
      return `This ${it} is NOT as it was signed: ${result.reason}.`;
    case 'INCOMPLETE':
      return `This copy is not complete: ${result.reason}.`;
    case 'UNEXPECTED':
      return `This ${it} is validly signed, but it is not what was expected: ${result.reason}.`;
    case 'INVALID':
      return `The check failed: ${result.reason}.`;
  }
}

function folderSection(w: Writer, t: TargetCheck): void {
  const c = t.manifest?.contents;
  if (!c) return;
  w.heading('Contents of the folder');
  w.field('Signed files', t.manifest!.total!.toLocaleString('en-US'));
  w.field('Unchanged', c.unchanged.toLocaleString('en-US'));
  for (const [label, list] of [['Changed', c.changed], ['Missing', c.missing], ['Added', c.added]] as const) {
    w.field(label, list.length.toLocaleString('en-US'), list.length ? { color: BAD, font: w.bold } : {});
  }
  if (c.excluded.length > 0) w.field('Not checked', `${c.excluded.slice(0, 20).join(', ')}${c.excluded.length > 20 ? ` and ${c.excluded.length - 20} more` : ''} (left out by the signer)`);
  const before = renamedFrom(t);
  if (before !== undefined) w.field('Signed as', before);
  for (const [label, list] of [['Changed files', c.changed], ['Missing files', c.missing], ['Added files', c.added]] as const) {
    if (list.length === 0) continue;
    w.need(40);
    w.y -= 6;
    w.text(label, { font: w.bold, size: 9.5, gap: 1 });
    for (const p of list.slice(0, MAX_NAMES)) w.text(p, { size: 9, x: 10 });
    if (list.length > MAX_NAMES) w.text(`and ${(list.length - MAX_NAMES).toLocaleString('en-US')} more`, { size: 9, x: 10, color: MUTED });
  }
}

function logSection(w: Writer, l: LogCheck): void {
  w.heading('Log');
  const result = logOutcome(l);
  w.field('Result', result.state, { font: w.bold, color: COLOURS[result.state] });
  if (result.reason) w.field('Reason', result.reason, { color: COLOURS[result.state] });
  if (!l.chain) return;
  const list = l.online?.anchors ?? [];
  w.field('Contents', describeContents(l, list).replace(/^./, (x) => x.toUpperCase()));
  if (l.firstChanged !== undefined && l.firstChanged > 0) w.field('Still intact', `Everything up to anchor ${l.firstChanged}`);
  w.field('Anchors', `${l.chain.anchors.length}${list[0]?.timestamp && l.lastAt ? `, from ${fmtDate(list[0].timestamp)} to ${fmtDate(l.lastAt)}` : ''}`);
  if (l.added && l.added.bytes > 0) w.field('Not anchored', `${plural(l.added.bytes, 'byte')} (${plural(l.added.lines, 'line')}) added since the last anchor: not covered`, { color: WARN });
  if (l.longestGap) w.field('Longest gap', `${fmtDuration(l.longestGap.ms)}, between anchors ${l.longestGap.after} and ${l.longestGap.after + 1}`);
  if (l.late.length > 0) w.field('Late', `${plural(l.late.length, 'gap')} longer than expected, after: ${l.late.slice(0, 50).map((g) => g.after).join(', ')}`, { color: WARN });
  if (l.stale) w.field('Stopped?', `Nothing anchored since ${fmtDate(l.lastAt!)}, longer ago than expected`, { color: WARN });
  if (l.online?.completenessCheck === 'skipped') w.field('Not checked', 'Revocations, and whether anchors are missing from this copy', { color: WARN });
  w.field('Signer', l.chain.signer, { font: w.mono, size: 8.5 });
  identityFields(w, l.online?.identities ?? []);
  w.field('Log id', toHex(l.chain.id), { font: w.mono, size: 8.5 });
}

function signaturesSection(w: Writer, t: TargetCheck): void {
  w.heading(t.signatures.length > 1 ? `Signatures (${t.signatures.length})` : 'Signature');
  t.signatures.forEach((x, i) => {
    const o = signatureOutcome(x);
    w.need(90);
    if (i > 0) w.y -= 10;
    w.field('Result', o.state, { font: w.bold, color: COLOURS[o.state] });
    if (o.reason) w.field('Reason', o.reason, { color: COLOURS[o.state] });
    const r = x.v?.result;
    if (r?.valid) {
      w.field('Signed by', r.signer, { font: w.mono, size: 8.5 });
      identityFields(w, x.v!.identities);
      w.field('Time', `${r.timestamp ? `${fmtDate(r.timestamp, true)}, ` : ''}round ${r.round}`);
      if (x.v!.atAnchor !== undefined) w.field('Covers', `The log up to anchor ${x.v!.atAnchor}`);
      if (r.tag !== undefined) w.field('Tag', `${r.tag} (set by the signer)`);
      if (x.v!.revocationCheck === 'skipped') w.field('Not checked', 'Whether the signer revoked it', { color: WARN });
      w.field('Transaction', r.txid, { font: w.mono, size: 8.5 });
      w.field('Fingerprint', toHex(x.v!.receipt!.file.hash), { font: w.mono, size: 8 });
    }
    w.field('Receipt', basename(x.receiptPath));
  });
}

function identityFields(w: Writer, list: readonly IdentityStatus[]): void {
  for (const i of list.slice(0, 5)) {
    const c = i.confirmation;
    if (c.status === 'confirmed') w.field('Identity', `${identityLabel(i.ref)} (confirmed: ${c.detail})`);
    else w.field('Identity', `${identityLabel(i.ref)}: ${c.status === 'unavailable' ? 'could not be confirmed' : 'NOT confirmed, claimed by the signer only'}`, { color: WARN });
  }
}

function anchorsSection(w: Writer, l: LogCheck): void {
  const list = l.online!.anchors;
  const cols = [0, 34, 150, 232, 306];
  const line = (cells: string[], font: PDFFont, color: RGB) => {
    w.need(14);
    cells.forEach((c, i) => w.page.drawText(safe(font, c), { x: M + cols[i]!, y: w.y, font, size: 8.5, color }));
    w.y -= 13;
  };
  const head = () => line(['No.', 'Time', 'Bytes covered', 'Contents', 'Transaction'], w.bold, MUTED);
  w.heading('Anchors');
  head();
  let page = w.page;
  list.slice(0, MAX_ANCHORS).forEach((a, i) => {
    w.need(14);
    if (w.page !== page) {
      page = w.page;
      head();
    }
    const at = l.firstChanged ?? Infinity;
    // Every later anchor covers the changed part too; that says nothing about what each one added.
    const state = a.problem ? 'invalid' : i === at ? 'changed' : i > at ? 'covers change' : a.revoked ? 'revoked' : 'as signed';
    line(
      [String(a.seq), a.timestamp ? fmtDate(a.timestamp) : 'unknown', a.size.toLocaleString('en-US'), state, `${a.txid.slice(0, 26)}...`],
      w.sans,
      state === 'as signed' ? INK : state === 'revoked' || state === 'covers change' ? WARN : BAD,
    );
  });
  if (list.length > MAX_ANCHORS) w.text(`and ${(list.length - MAX_ANCHORS).toLocaleString('en-US')} more anchors (all were checked; stele verify --json lists them)`, { size: 9, color: MUTED });
  w.y -= 4;
}
