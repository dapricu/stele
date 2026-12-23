import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFRawStream,
  PDFString,
  StandardFonts,
  rgb,
  type PDFFont,
  type PDFPage,
  type RGB,
} from 'pdf-lib';
import QRCode from 'qrcode';
import { inflateSync } from 'node:zlib';

/**
 * Printable certificate for a verified attestation.
 *
 * Only built from a VALID verification result, so every fact on it was just
 * checked against the chain. The `.stele.json` receipt is embedded as a PDF
 * attachment: the PDF alone carries everything needed to verify again later
 * (`stele verify <file> --receipt <certificate>.pdf`).
 */
export interface CertificateInput {
  /** Name of the file that was actually checked. */
  fileName: string;
  /** The name stored in the receipt, if different (not part of the fingerprint). */
  nameInReceipt?: string;
  fileSize: number;
  fileHashHex: string;
  receiptJson: string;
  receiptFileName: string;
  signer: string;
  /** Identities confirmed in both directions (on-chain declaration + the identity lists the address). */
  identities?: string[];
  authorizer?: string;
  round: number;
  timestamp?: Date;
  txid: string;
  tag?: string;
  /** Position in a batch signed with one transaction (index is 0-based). */
  batch?: { index: number; n: number };
  networkLabel: string; // e.g. "Algorand Testnet"
  explorerUrl: string;
  nodes: number;
  generatedAt: Date;
  version: string;
}

export const A4 = { w: 595.28, h: 841.89 };
export const M = 56; // page margin
export const INK = rgb(0.07, 0.09, 0.13);
export const MUTED = rgb(0.42, 0.45, 0.5);
export const ACCENT = rgb(0.05, 0.33, 0.33);
export const RULE = rgb(0.87, 0.89, 0.91);
const PANEL = rgb(0.965, 0.97, 0.975);
export const OK = rgb(0.07, 0.47, 0.29);
export const WHITE = rgb(1, 1, 1);

interface Fonts {
  sans: PDFFont;
  bold: PDFFont;
  mono: PDFFont;
}

export async function buildCertificate(input: CertificateInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const fonts: Fonts = {
    sans: await doc.embedFont(StandardFonts.Helvetica),
    bold: await doc.embedFont(StandardFonts.HelveticaBold),
    mono: await doc.embedFont(StandardFonts.Courier),
  };
  const page = doc.addPage([A4.w, A4.h]);
  const contentW = A4.w - 2 * M;
  let y = A4.h - M;

  // Header
  spaced(page, 'STELE', M, y, fonts.bold, 11, ACCENT, 3);
  const right = 'PROOF OF SIGNATURE';
  spaced(page, right, A4.w - M - spacedWidth(right, fonts.sans, 8, 1.6), y + 1, fonts.sans, 8, MUTED, 1.6);
  y -= 14;
  page.drawLine({ start: { x: M, y }, end: { x: A4.w - M, y }, thickness: 0.8, color: RULE });

  // Document name
  y -= 34;
  text(page, 'DOCUMENT', M, y, fonts.sans, 7.5, MUTED, 1.2);
  y -= 26;
  for (const line of wrap(safe(fonts.bold, input.fileName), fonts.bold, 22, contentW).slice(0, 2)) {
    page.drawText(line, { x: M, y, font: fonts.bold, size: 22, color: INK });
    y -= 27;
  }

  if (input.nameInReceipt !== undefined) {
    page.drawText(safe(fonts.sans, `Name in the receipt: ${input.nameInReceipt} (not part of the fingerprint)`).slice(0, 110), {
      x: M, y: y + 6, font: fonts.sans, size: 8.5, color: MUTED,
    });
    y -= 12;
  }

  // Status pill
  y -= 4;
  const pill = 'VERIFIED';
  const pillW = spacedWidth(pill, fonts.bold, 8.5, 1.2) + 20;
  page.drawRectangle({ x: M, y: y - 5, width: pillW, height: 18, color: OK, borderColor: OK });
  spaced(page, pill, M + 10, y, fonts.bold, 8.5, WHITE, 1.2);
  page.drawText(
    safe(fonts.sans, `Checked against ${input.networkLabel} on ${fmtDate(input.generatedAt)} · signature verified locally`),
    { x: M + pillW + 10, y, font: fonts.sans, size: 8.5, color: MUTED },
  );

  // Statement
  y -= 36;
  const when = input.timestamp ? `${fmtDate(input.timestamp)}` : `round ${input.round}`;
  const statement =
    `This file existed, byte for byte, and was signed by the account below no later than ${when}` +
    (input.timestamp ? ` (Algorand round ${input.round}).` : '.');
  for (const line of wrap(statement, fonts.sans, 12, contentW)) {
    page.drawText(line, { x: M, y, font: fonts.sans, size: 12, color: INK });
    y -= 17;
  }

  // Details (left) and QR (right)
  y -= 18;
  const qrSize = 118;
  const leftW = contentW - qrSize - 28;
  const detailsTop = y;
  const field = (label: string, lines: { t: string; font: PDFFont; size: number; color?: RGB }[]) => {
    text(page, label.toUpperCase(), M, y, fonts.sans, 7.5, MUTED, 1.2);
    y -= 14;
    for (const l of lines) {
      for (const part of wrap(safe(l.font, l.t), l.font, l.size, leftW)) {
        page.drawText(part, { x: M, y, font: l.font, size: l.size, color: l.color ?? INK });
        y -= l.size + 4;
      }
    }
    y -= 12;
  };

  field('Signed by', [
    { t: input.signer, font: fonts.mono, size: 9.5 },
    { t: 'Algorand account, Falcon-1024 post-quantum signature', font: fonts.sans, size: 8.5, color: MUTED },
  ]);
  if (input.identities && input.identities.length > 0) {
    field('Identity of the signer', input.identities.slice(0, 3).map((t) => ({ t, font: fonts.sans, size: 9.5 })));
  }
  if (input.authorizer) {
    field('Authorised by', [
      { t: input.authorizer, font: fonts.mono, size: 9.5 },
      { t: 'Falcon-1024 key the account is rekeyed to', font: fonts.sans, size: 8.5, color: MUTED },
    ]);
  }
  field('Time', [
    { t: input.timestamp ? fmtDate(input.timestamp, true) : 'not available', font: fonts.sans, size: 10.5 },
    { t: `Block time of round ${input.round}`, font: fonts.sans, size: 8.5, color: MUTED },
  ]);
  field('File fingerprint (SHA-512)', [
    ...hexLines(input.fileHashHex).map((t) => ({ t, font: fonts.mono, size: 9 })),
    { t: `${fmtInt(input.fileSize)} bytes`, font: fonts.sans, size: 8.5, color: MUTED },
  ]);
  field('Transaction', [
    { t: input.txid, font: fonts.mono, size: 9 },
    {
      t: input.batch
        ? `${input.networkLabel} · file ${input.batch.index + 1} of ${input.batch.n} signed together`
        : input.networkLabel,
      font: fonts.sans,
      size: 8.5,
      color: MUTED,
    },
  ]);
  if (input.tag !== undefined) field('Public tag', [{ t: input.tag, font: fonts.sans, size: 10.5 }]);

  // QR code to the transaction in a block explorer
  const qrX = A4.w - M - qrSize;
  const qrY = detailsTop - qrSize + 6;
  drawQr(page, input.explorerUrl, qrX, qrY, qrSize);
  const cap1 = 'Scan to open the transaction';
  page.drawText(cap1, { x: qrX + (qrSize - fonts.sans.widthOfTextAtSize(cap1, 7.5)) / 2, y: qrY - 14, font: fonts.sans, size: 7.5, color: MUTED });
  const host = safe(fonts.sans, new URL(input.explorerUrl).host);
  page.drawText(host, { x: qrX + (qrSize - fonts.sans.widthOfTextAtSize(host, 7.5)) / 2, y: qrY - 25, font: fonts.sans, size: 7.5, color: MUTED });

  // "How to check" panel, anchored above the footer
  const steps = [
    `Keep this PDF with the original file. It carries the receipt (${input.receiptFileName}) as an attachment, with the salt and Merkle path the check needs.`,
    `With Stele: stele verify "${input.fileName}" --receipt <this PDF>`,
    'Without Stele: the protocol is public (Stele README, "Protocol"). Any Algorand node and a SHA-512 implementation are enough to repeat the check.',
  ];
  const panelPad = 16;
  const stepW = contentW - 2 * panelPad - 16;
  const stepLines = steps.map((s) => wrap(safe(fonts.sans, s), fonts.sans, 8.5, stepW));
  const panelH = panelPad * 2 + 18 + stepLines.reduce((n, l) => n + l.length * 12 + 5, 0);
  const panelY = 86;
  page.drawRectangle({ x: M, y: panelY, width: contentW, height: panelH, color: PANEL });
  let py = panelY + panelH - panelPad - 8;
  page.drawText('How to check this certificate', { x: M + panelPad, y: py, font: fonts.bold, size: 9.5, color: INK });
  py -= 18;
  stepLines.forEach((lines, i) => {
    page.drawText(`${i + 1}`, { x: M + panelPad, y: py, font: fonts.bold, size: 8.5, color: ACCENT });
    for (const l of lines) {
      page.drawText(l, { x: M + panelPad + 16, y: py, font: fonts.sans, size: 8.5, color: INK });
      py -= 12;
    }
    py -= 5;
  });

  // Footer
  page.drawLine({ start: { x: M, y: 64 }, end: { x: A4.w - M, y: 64 }, thickness: 0.8, color: RULE });
  page.drawText(`Generated by stele ${input.version} · ${fmtDate(input.generatedAt)}`, {
    x: M, y: 50, font: fonts.sans, size: 7.5, color: MUTED,
  });
  const disclaimer = `${input.networkLabel}${/testnet/i.test(input.networkLabel) ? ' is a test network' : ''} · not a qualified electronic signature (eIDAS)`;
  page.drawText(disclaimer, {
    x: A4.w - M - fonts.sans.widthOfTextAtSize(disclaimer, 7.5), y: 50, font: fonts.sans, size: 7.5, color: MUTED,
  });

  // Metadata and the embedded receipt
  doc.setTitle(`Stele certificate — ${input.fileName}`);
  doc.setSubject(`Falcon-1024 signature of ${input.fileName}, ${input.networkLabel} round ${input.round}`);
  doc.setCreator(`stele ${input.version}`);
  doc.setProducer(`stele ${input.version} (pdf-lib)`);
  doc.setCreationDate(input.generatedAt);
  doc.setModificationDate(input.generatedAt);
  await doc.attach(new TextEncoder().encode(input.receiptJson), input.receiptFileName, {
    mimeType: 'application/json',
    description: 'Stele receipt: needed to verify the signature',
    creationDate: input.generatedAt,
    modificationDate: input.generatedAt,
  });
  return doc.save();
}

/** Extract the embedded `.stele.json` receipt from a Stele PDF certificate. */
export async function receiptFromPdf(bytes: Uint8Array): Promise<string | undefined> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const names = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
  const tree = names?.lookupMaybe(PDFName.of('EmbeddedFiles'), PDFDict);
  const arr = tree?.lookupMaybe(PDFName.of('Names'), PDFArray);
  if (!arr) return undefined;
  for (let i = 0; i + 1 < arr.size(); i += 2) {
    const spec = arr.lookup(i + 1, PDFDict);
    const rawName = spec.lookup(PDFName.of('UF')) ?? spec.lookup(PDFName.of('F'));
    const name = rawName instanceof PDFString || rawName instanceof PDFHexString ? rawName.decodeText() : '';
    if (!name.endsWith('.stele.json')) continue;
    const ef = spec.lookupMaybe(PDFName.of('EF'), PDFDict);
    const stream = ef?.lookup(PDFName.of('F'));
    if (!(stream instanceof PDFRawStream)) continue;
    return new TextDecoder().decode(decodeAttachment(stream));
  }
  return undefined;
}

/** A receipt is a few KB; refuse to inflate attachments beyond this. */
const MAX_ATTACHMENT_BYTES = 1024 * 1024;

/**
 * Decode an embedded file with a hard size limit, so a crafted PDF cannot
 * exhaust memory (a "zip bomb"). Only no filter or FlateDecode is accepted.
 */
function decodeAttachment(stream: PDFRawStream): Uint8Array {
  const filter = stream.dict.lookup(PDFName.of('Filter'));
  const raw = stream.getContents();
  if (filter === undefined) {
    if (raw.length > MAX_ATTACHMENT_BYTES) throw new Error('embedded receipt is too large');
    return raw;
  }
  const name = filter instanceof PDFArray && filter.size() === 1 ? filter.lookup(0) : filter;
  if (name !== PDFName.of('FlateDecode')) throw new Error('embedded receipt uses an unsupported PDF filter');
  try {
    return new Uint8Array(inflateSync(raw, { maxOutputLength: MAX_ATTACHMENT_BYTES }));
  } catch (e) {
    throw new Error(`embedded receipt could not be decompressed (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
  }
}

// ---------------------------------------------------------------------------

function drawQr(page: PDFPage, url: string, x: number, y: number, size: number): void {
  const qr = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const quiet = 2;
  const cell = size / (n + 2 * quiet);
  page.drawRectangle({ x, y, width: size, height: size, color: WHITE, borderColor: RULE, borderWidth: 0.8 });
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!qr.modules.get(r, c)) continue;
      page.drawRectangle({
        x: x + (quiet + c) * cell,
        y: y + size - (quiet + r + 1) * cell,
        width: cell + 0.05, // tiny overlap avoids hairline gaps in some viewers
        height: cell + 0.05,
        color: INK,
      });
    }
  }
}

function text(page: PDFPage, t: string, x: number, y: number, font: PDFFont, size: number, color: RGB, tracking = 0) {
  if (tracking) spaced(page, t, x, y, font, size, color, tracking);
  else page.drawText(t, { x, y, font, size, color });
}

/** Letter-spaced text (for small caps labels). */
export function spaced(page: PDFPage, t: string, x: number, y: number, font: PDFFont, size: number, color: RGB, tracking: number) {
  let cx = x;
  for (const ch of t) {
    page.drawText(ch, { x: cx, y, font, size, color });
    cx += font.widthOfTextAtSize(ch, size) + tracking;
  }
}

export function spacedWidth(t: string, font: PDFFont, size: number, tracking: number): number {
  return [...t].reduce((w, ch) => w + font.widthOfTextAtSize(ch, size) + tracking, 0) - tracking;
}

/** Greedy word wrap; very long tokens (hashes, addresses) are broken by width. */
export function wrap(t: string, font: PDFFont, size: number, maxW: number): string[] {
  const lines: string[] = [];
  let cur = '';
  const push = () => {
    if (cur) lines.push(cur);
    cur = '';
  };
  for (const word of t.split(/\s+/).filter(Boolean)) {
    const candidate = cur ? `${cur} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxW) {
      cur = candidate;
      continue;
    }
    push();
    let rest = word;
    while (font.widthOfTextAtSize(rest, size) > maxW) {
      let k = rest.length;
      while (k > 1 && font.widthOfTextAtSize(rest.slice(0, k), size) > maxW) k--;
      lines.push(rest.slice(0, k));
      rest = rest.slice(k);
    }
    cur = rest;
  }
  push();
  return lines.length ? lines : [''];
}

/**
 * The PDF standard fonts only cover Latin-1-ish (WinAnsi) characters. Replace
 * anything else (e.g. CJK file names) with "?" so drawing never fails; the
 * exact name is still in the embedded receipt, and the hash identifies the file.
 */
export function safe(font: PDFFont, t: string): string {
  let out = '';
  for (const ch of t) {
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      out += '?';
    }
  }
  return out;
}

function hexLines(hex: string): string[] {
  const groups = hex.match(/.{1,8}/g) ?? [];
  const lines: string[] = [];
  for (let i = 0; i < groups.length; i += 4) lines.push(groups.slice(i, i + 4).join(' '));
  return lines;
}

export function fmtDate(d: Date, seconds = false): string {
  const iso = d.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, seconds ? 19 : 16)} UTC`;
}

function fmtInt(n: number): string {
  return n.toLocaleString('en-US');
}
