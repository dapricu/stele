import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { RECEIPT_SUFFIX, buildReceipts, prepareAttestation, serializeReceipt, toHex } from '@stele/core';
import { pdfCommand } from './certificate.js';
import { CliError } from './chain.js';
import type { Config } from './config.js';
import { expandFileArgs, hashFile } from './files.js';
import { keyDescription, openSigningContext, sendSelfPayment } from './submit.js';
import { clean, row, type Style } from './ui.js';

export interface SignOptions {
  tag?: string;
  /** Also write a PDF certificate per file after confirmation. */
  pdf?: boolean;
  /** Skip the Mainnet confirmation (--yes). */
  yes?: boolean;
  version: string;
  log: (line: string) => void;
  style: Style;
}

/**
 * Sign one or more files in a single transaction (README: Protocol).
 * Each file gets its own random salt, leaf and receipt; the Merkle root of
 * all leaves goes on-chain, so the cost is the same for 1 or 1,000 files.
 */
export async function signCommand(fileArgs: string[], cfg: Config, opts: SignOptions): Promise<number> {
  const { log, style: s } = opts;
  const files = expandFileArgs(fileArgs);
  const targets = files.map((path) => ({ path, receipt: path + RECEIPT_SUFFIX, pending: path + RECEIPT_SUFFIX + '.pending' }));
  for (const t of targets) {
    for (const p of [t.receipt, t.pending]) {
      if (existsSync(p)) {
        throw new CliError(`${p} already exists. Move it somewhere safe first: it holds the only copy of that signature's salt.`);
      }
    }
  }

  const ctx = await openSigningContext(cfg, { log, style: s, yes: opts.yes });

  // 1-2. Fingerprint each file (streamed), salt, Merkle tree, note.
  if (files.length > 1) log(s.dim(`Fingerprinting ${files.length} files…`));
  const hashed = [];
  for (const path of files) hashed.push({ name: basename(path), hash: (await hashFile(path)).sha512 });
  const prepared = prepareAttestation(hashed, { tag: opts.tag });

  log('');
  log(`${s.bold('Signing')} ${files.length === 1 ? clean(files[0]!) : `${files.length} files in one transaction`}`);
  log('');
  if (files.length === 1) {
    log(row(s, 'fingerprint', `${toHex(prepared.items[0]!.hash).slice(0, 32)}… ${s.dim('(SHA-512)')}`));
  } else {
    const w = String(files.length).length;
    files.forEach((f, i) => log(row(s, i === 0 ? 'files' : '', `${s.dim(String(i + 1).padStart(w) + '.')} ${clean(f)}`)));
    log(row(s, 'root', `${toHex(prepared.root).slice(0, 32)}… ${s.dim('(Merkle root, SHA-512)')}`));
  }
  log(row(s, 'signer', ctx.sender));
  log(row(s, 'key', keyDescription(ctx, s)));
  if (opts.tag !== undefined) log(row(s, 'tag', `${opts.tag} ${s.dim('(public)')}`));

  // 3-4. Publish. Draft receipts are written BEFORE submitting: the salts exist
  // nowhere else, so a crash after submission must not lose them.
  const { txid, round } = await sendSelfPayment(ctx, prepared.note, log, s, {
    beforeSubmit: (id) => {
      const drafts = buildReceipts(prepared, { network: ctx.network, txid: id, round: 0, signer: ctx.sender });
      targets.forEach((t, i) => writeFileSync(t.pending, serializeReceipt(drafts[i]!), { flag: 'wx' }));
    },
    onRejected: () => targets.forEach((t) => existsSync(t.pending) && unlinkSync(t.pending)),
    notConfirmedHint: (id) =>
      `Draft receipts are kept as *${RECEIPT_SUFFIX}.pending; once ${id} confirms, rename each to drop ".pending" ` +
      '(stele verify accepts them as they are, too).',
  });

  // 5. Final receipts next to the files.
  const receipts = buildReceipts(prepared, { network: ctx.network, txid, round, signer: ctx.sender });
  for (const [i, t] of targets.entries()) {
    try {
      // 'wx': never replace a receipt that appeared meanwhile; the draft stays as a backup then.
      writeFileSync(t.receipt, serializeReceipt(receipts[i]!), { flag: 'wx' });
    } catch (e) {
      throw new CliError(
        `could not write ${t.receipt} (${(e as NodeJS.ErrnoException).code ?? 'error'}). ` +
          `The signature is on-chain; its receipt is kept in ${t.pending}.`,
      );
    }
    unlinkSync(t.pending);
  }
  if (files.length === 1) log(row(s, 'receipt', clean(targets[0]!.receipt)));
  else log(row(s, 'receipts', `${files.length} × <file>${RECEIPT_SUFFIX}, next to each file`));
  log('');
  log(
    `${s.ok ? s.ok + ' ' : ''}${s.bold('Signed.')} ${s.dim(
      `Keep each receipt with its file: without it that signature cannot be verified.`,
    )}`,
  );

  if (opts.pdf) {
    let worst = 0;
    for (const t of targets) {
      log('');
      try {
        worst = Math.max(worst, await pdfCommand(t.path, cfg, { version: opts.version, log, style: s }));
      } catch (e) {
        // Signing already succeeded; make that unmistakable.
        log(row(s, 'certificate', s.yellow(`not written: ${clean((e as Error).message)}`)));
        log(s.dim(`  The signature and receipt are fine. Make the certificate later with: stele pdf "${clean(t.path)}"`));
        worst = Math.max(worst, 2);
      }
    }
    return worst;
  }
  return 0;
}
