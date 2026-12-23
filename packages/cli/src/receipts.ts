import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { RECEIPT_SUFFIX } from '@stele/core';

/**
 * Where receipts live. The first signature of a file is `<file>.stele.json`;
 * later ones, by other accounts, are `<file>.stele.<first 8 characters of the
 * signer>.json`, so several people can sign the same file side by side.
 */
const EXTRA = /^\.stele\.([A-Z2-7]{8})\.json$/;

export function extraReceiptPath(file: string, signer: string): string {
  return `${file}.stele.${signer.slice(0, 8)}.json`;
}

/** The certificate that goes with a receipt: same name, with .pdf. */
export function certificatePathFor(file: string, receiptPath: string): string {
  const rest = basename(receiptPath).slice(basename(file).length);
  const beside = basename(receiptPath).startsWith(basename(file)) && EXTRA.test(rest);
  return file + (beside ? rest.replace(/\.json$/, '.pdf') : '.stele.pdf');
}

/** Every receipt next to a file: the first signature, then the others by name. */
export function receiptsFor(file: string): string[] {
  const first = file + RECEIPT_SUFFIX;
  const dir = dirname(file);
  const base = basename(file);
  const others = existsSync(dir)
    ? readdirSync(dir)
        .filter((n) => n.startsWith(base) && EXTRA.test(n.slice(base.length)))
        .sort()
        // Same shape of path as the file was given with ("a.txt", not "./a.txt").
        .map((n) => (dir === '.' && !file.startsWith('.') ? n : join(dir, n)))
    : [];
  return [...(existsSync(first) ? [first] : []), ...others];
}
