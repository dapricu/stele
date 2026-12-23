import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { explorerTransactionUrl, identityLabel, toHex } from '@stele/core';
import { CliError, NETWORK_LABEL } from './chain.js';
import type { Config } from './config.js';
import { buildCertificate, receiptFromPdf } from './pdf.js';
import { isSteleProof, pathKey } from './files.js';
import { certificatePathFor } from './receipts.js';
import { clean, row, type Style } from './ui.js';
import { exitCode, runVerification } from './check.js';
import { printVerification } from './verify.js';

export interface PdfOptions {
  receipt?: string;
  out?: string;
  /** Allow replacing an existing file that is not a Stele certificate. */
  force?: boolean;
  version: string;
  log: (line: string) => void;
  style: Style;
}

/** Verify the file, then (only if valid) write a PDF certificate. */
export async function pdfCommand(filePath: string, cfg: Config, opts: PdfOptions): Promise<number> {
  const v = await runVerification(filePath, opts.receipt, cfg);
  printVerification(v, opts.log, opts.style);
  if (!v.result.valid || v.revokedBy.length > 0) {
    opts.log(opts.style.dim(`No certificate written: the ${v.result.valid ? 'signature was revoked' : 'file did not verify'}.`));
    return exitCode(v);
  }
  const out = opts.out ?? certificatePathFor(filePath, v.receiptPath);
  await checkOutputPath(out, [filePath, v.receiptPath], Boolean(opts.force));
  const r = v.result;
  // The headline is the file actually checked; the receipt's stored name is
  // not part of the fingerprint, so it is only shown if it differs.
  const checkedName = basename(filePath);
  const receiptName = v.receipt!.file.name;
  const pdf = await buildCertificate({
    fileName: checkedName,
    ...(receiptName && receiptName !== checkedName ? { nameInReceipt: receiptName } : {}),
    fileSize: v.fileSize,
    ...(r.n > 1 ? { batch: { index: v.receipt!.merkle.index, n: r.n } } : {}),
    fileHashHex: toHex(v.receipt!.file.hash),
    receiptJson: v.receiptText!,
    receiptFileName: `${checkedName}.stele.json`,
    signer: r.signer,
    ...(r.authorizer ? { authorizer: r.authorizer } : {}),
    round: r.round,
    ...(r.timestamp ? { timestamp: r.timestamp } : {}),
    txid: r.txid,
    ...(r.tag !== undefined ? { tag: r.tag } : {}),
    networkLabel: NETWORK_LABEL[v.network ?? 'testnet'],
    explorerUrl: explorerTransactionUrl(v.network ?? 'testnet', r.txid),
    identities: v.identities
      .filter((i) => i.confirmation.status === 'confirmed')
      .map((i) => `${identityLabel(i.ref)} (confirmed: ${i.confirmation.detail})`),
    nodes: v.nodes,
    generatedAt: new Date(),
    version: opts.version,
  });
  writeFileSync(out, pdf);
  opts.log('');
  opts.log(row(opts.style, 'certificate', clean(out)));
  return 0;
}

/**
 * Where a certificate may be written: never over the checked file or its
 * receipt (compared by real path, case-insensitively where the file system
 * is), and over another existing file only if it is an earlier Stele
 * certificate or --force is given.
 */
export async function checkOutputPath(out: string, protectedPaths: string[], force: boolean): Promise<void> {
  const key = (p: string) => pathKey(existsSync(p) ? realpathSync(p) : resolve(p));
  for (const p of protectedPaths) {
    if (key(out) === key(p)) throw new CliError(`refusing to write the certificate over ${p}`);
  }
  if (existsSync(out) && isSteleProof(basename(out))) throw new CliError(`refusing to write over ${out}: it is part of a proof`);
  if (!existsSync(out) || force) return;
  if (!statSync(out).isFile()) throw new CliError(`${out} exists and is not a file`);
  let isCertificate = false;
  try {
    isCertificate = (await receiptFromPdf(new Uint8Array(readFileSync(out)))) !== undefined;
  } catch {
    isCertificate = false;
  }
  if (!isCertificate) {
    throw new CliError(`${out} already exists and is not a Stele certificate; refusing to overwrite it (use --force)`);
  }
}
