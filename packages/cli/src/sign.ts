import { existsSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { RECEIPT_SUFFIX, buildReceipts, fingerprint, prepareAttestation, serializeReceipt, toHex, utf8 } from '@stele/core';
import { pdfCommand } from './certificate.js';
import { CliError } from './chain.js';
import type { Config } from './config.js';
import { expandFileArgs, hashFile, pathKey } from './files.js';
import { buildFolderManifest, isInside, manifestPathFor, parseExcludes, type FolderManifest } from './folder.js';
import { keyDescription, openSigningContext, sendSelfPayment } from './submit.js';
import { clean, listShort, plural, row, type Style } from './ui.js';

export interface SignOptions {
  tag?: string;
  /** Patterns to leave out of folders (--exclude). */
  exclude?: string[];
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
 *
 * A folder is signed through its manifest: a list of its files and their
 * fingerprints, written next to the folder and signed like any other file.
 */
export async function signCommand(fileArgs: string[], cfg: Config, opts: SignOptions): Promise<number> {
  const { log, style: s } = opts;
  const files = expandFileArgs(fileArgs);
  const targets = files.map((given) => {
    const isFolder = statSync(given).isDirectory();
    const path = isFolder ? manifestPathFor(given) : given;
    return { given, isFolder, path, receipt: path + RECEIPT_SUFFIX, pending: path + RECEIPT_SUFFIX + '.pending' };
  });
  const folders = targets.filter((t) => t.isFolder);
  parseExcludes(opts.exclude ?? []); // report a bad pattern before doing any work
  if (opts.exclude?.length && folders.length === 0) throw new CliError('--exclude only applies when signing a folder');
  for (const f of folders) {
    const inside = targets.find((t) => t !== f && isInside(f.given, t.path, pathKey));
    if (inside) {
      throw new CliError(
        `${inside.given} is inside ${f.given}, and its receipt would change that folder. ` +
          'Signing the folder already covers its files; otherwise sign them separately.',
      );
    }
  }
  for (const t of targets) {
    if (t.isFolder && existsSync(t.path)) {
      throw new CliError(`${t.path} already exists: this folder was signed before. Move it and its receipt somewhere safe first.`);
    }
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
  const manifests = new Map<string, FolderManifest>();
  for (const t of targets) {
    if (t.isFolder) {
      log(s.dim(`Fingerprinting the files in ${clean(t.given)}…`));
      const manifest = await buildFolderManifest(t.given, opts.exclude);
      manifests.set(t.path, manifest);
      hashed.push({ name: basename(t.path), hash: fingerprint(utf8(manifest.text)) });
    } else {
      hashed.push({ name: basename(t.path), hash: (await hashFile(t.path)).sha512 });
    }
  }
  const prepared = prepareAttestation(hashed, { tag: opts.tag });

  log('');
  log(`${s.bold('Signing')} ${files.length === 1 ? clean(files[0]!) : `${files.length} ${folders.length ? 'items' : 'files'} in one transaction`}`);
  log('');
  if (files.length === 1) {
    log(row(s, 'fingerprint', `${toHex(prepared.items[0]!.hash).slice(0, 32)}… ${s.dim('(SHA-512)')}`));
  } else {
    const w = String(files.length).length;
    files.forEach((f, i) => log(row(s, i === 0 ? (folders.length ? 'items' : 'files') : '', `${s.dim(String(i + 1).padStart(w) + '.')} ${clean(f)}`)));
    log(row(s, 'root', `${toHex(prepared.root).slice(0, 32)}… ${s.dim('(Merkle root, SHA-512)')}`));
  }
  for (const f of folders) {
    const m = manifests.get(f.path)!;
    log(row(s, 'folder', `${clean(f.given)} ${s.dim(`· ${plural(m.count, 'file')}, ${fmtSize(m.bytes)}`)}`));
    if (m.excluded.length > 0) log(row(s, 'left out', `${listShort(m.excluded)} ${s.dim('(not signed)')}`));
  }
  log(row(s, 'signer', ctx.sender));
  log(row(s, 'key', keyDescription(ctx, s)));
  if (opts.tag !== undefined) log(row(s, 'tag', `${opts.tag} ${s.dim('(public)')}`));

  // 3-4. Publish. Draft receipts are written BEFORE submitting: the salts exist
  // nowhere else, so a crash after submission must not lose them.
  // The same goes for folder manifests, which are what was fingerprinted.
  const written: string[] = [];
  const writeNew = (path: string, text: string) => {
    writeFileSync(path, text, { flag: 'wx' });
    written.push(path);
  };
  const { txid, round } = await sendSelfPayment(ctx, prepared.note, log, s, {
    beforeSubmit: (id) => {
      const drafts = buildReceipts(prepared, { network: ctx.network, txid: id, round: 0, signer: ctx.sender });
      try {
        targets.forEach((t, i) => {
          const manifest = manifests.get(t.path);
          if (manifest) writeNew(t.path, manifest.text);
          writeNew(t.pending, serializeReceipt(drafts[i]!));
        });
      } catch (e) {
        // Nothing has been submitted yet: leave no half-written set behind.
        written.forEach((p) => unlinkSync(p));
        throw new CliError(`cannot write ${(e as NodeJS.ErrnoException).path ?? 'the receipts'} (${(e as NodeJS.ErrnoException).code ?? 'error'}). Nothing was sent to the network.`);
      }
    },
    onRejected: () => written.forEach((p) => existsSync(p) && unlinkSync(p)),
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
  for (const f of folders) log(row(s, 'manifest', clean(f.path)));
  if (files.length === 1) log(row(s, 'receipt', clean(targets[0]!.receipt)));
  else log(row(s, 'receipts', `${files.length} × <file>${RECEIPT_SUFFIX}, next to each file`));
  log('');
  log(
    `${s.ok ? s.ok + ' ' : ''}${s.bold('Signed.')} ${s.dim(
      folders.length > 0
        ? 'Keep each manifest and receipt: without them that signature cannot be verified.'
        : 'Keep each receipt with its file: without it that signature cannot be verified.',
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

function fmtSize(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let u = 0;
  while (value >= 1000 && u < units.length - 1) {
    value /= 1000;
    u++;
  }
  return `${u === 0 ? value : value.toFixed(1)} ${units[u]}`;
}
