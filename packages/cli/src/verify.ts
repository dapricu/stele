import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import {
  MANIFEST_SUFFIX,
  ManifestError,
  RECEIPT_SUFFIX,
  ReceiptError,
  UnavailableError,
  bytesEqual,
  fingerprint,
  folderMatches,
  identityLabel,
  parseManifest,
  parseReceipt,
  verifyOnline,
  type IdentityStatus,
  type NetworkName,
  type Receipt,
  type Revocation,
  type VerifyResult,
} from '@stele/core';
import { CliError, NETWORK_LABEL, nodeIdentityEnv } from './chain.js';
import { chainSources, forNetwork, type Config } from './config.js';
import { hashFile } from './files.js';
import { checkFolder, manifestPathFor, type FolderCheck } from './folder.js';
import { receiptFromPdf } from './pdf.js';
import { clean, listShort, plural, row, status, type Style } from './ui.js';

export interface VerifyOptions {
  receipt?: string;
  /** Folder manifest (--manifest), when verifying a folder. */
  manifest?: string;
  json?: boolean;
  skipRevocationCheck?: boolean;
  skipIdentityCheck?: boolean;
  log: (line: string) => void;
  style: Style;
}

export interface Verification {
  filePath: string;
  receiptPath: string;
  fileSize: number;
  network?: NetworkName;
  result: VerifyResult;
  receipt?: Receipt;
  /** Receipt JSON text exactly as read (from the .stele.json or the PDF). */
  receiptText?: string;
  /** Revocations by the signer that cover this attestation (empty = not revoked). */
  revokedBy: Revocation[];
  revocationCheck: 'checked' | 'skipped' | 'not-applicable';
  identities: IdentityStatus[];
  identityCheck: 'checked' | 'skipped' | 'unavailable' | 'not-applicable';
  identityError?: string;
  nodes: number;
}

/**
 * Exit codes: 0 valid, 1 invalid, 2 could not check (I/O, network, config,
 * disagreeing nodes, incomplete revocation search), 4 valid signature but the
 * signer has revoked it. The checks themselves live in @stele/core
 * (verifyOnline), shared with the browser verifier.
 */
export async function verifyCommand(filePath: string, cfg: Config, opts: VerifyOptions): Promise<number> {
  if (existsSync(filePath) && statSync(filePath).isDirectory()) return verifyFolder(filePath, cfg, opts);
  if (opts.manifest !== undefined) throw new CliError('--manifest only applies when verifying a folder');
  const v = await runVerification(filePath, opts.receipt, cfg, opts);
  if (opts.json) {
    opts.log(JSON.stringify(verificationJson(v), null, 2));
  } else {
    printVerification(v, opts.log, opts.style);
    if (v.result.valid && filePath.endsWith(MANIFEST_SUFFIX)) {
      opts.log(opts.style.yellow('This checked the signed list only, not the files in it. To check them: stele verify <folder>'));
    }
  }
  return exitCode(v);
}

function verificationJson(v: Verification) {
  return {
    file: v.filePath,
    receipt: v.receiptPath,
    network: v.network,
    algodNodes: v.nodes,
    ...v.result,
    revoked: v.revokedBy.length > 0,
    revocationCheck: v.revocationCheck,
    revocations: v.revokedBy,
    identityCheck: v.identityCheck,
    ...(v.identityError ? { identityError: v.identityError } : {}),
    identities: v.identities.map((i) => ({
      identity: i.ref.id,
      declaredRound: i.round,
      declaredTxid: i.txid,
      ...(i.declaredAt ? { declaredAt: i.declaredAt } : {}),
      ...i.confirmation,
    })),
  };
}

/** Manifests are read into memory; this allows roughly two million files. */
const MAX_MANIFEST_BYTES = 400 * 1024 * 1024;

/**
 * Verify a folder: first that its manifest was signed, then that the folder
 * holds exactly the files the manifest lists. `valid` means both. Any
 * difference (changed, missing or added files) is exit code 1.
 */
async function verifyFolder(folder: string, cfg: Config, opts: VerifyOptions): Promise<number> {
  const { log, style: s } = opts;
  const manifestPath = opts.manifest ?? manifestPathFor(folder);
  if (!existsSync(manifestPath)) {
    throw new CliError(`no manifest found at ${manifestPath}. If this folder was signed with Stele, give its manifest with --manifest <path>.`);
  }
  if (statSync(manifestPath).size > MAX_MANIFEST_BYTES) throw new CliError(`${manifestPath} is too large to be read`);
  const v = await runVerification(manifestPath, opts.receipt, cfg, opts);
  const fail = (reason: string) => {
    if (opts.json) log(JSON.stringify({ folder, manifest: manifestPath, ...verificationJson(v), valid: false, signatureValid: v.result.valid, reason }, null, 2));
    else {
      log(`${status(s, false, 'INVALID')}  ${clean(folder)}`);
      log(row(s, 'reason', clean(reason)));
    }
    return 1;
  };
  if (!v.result.valid) return fail(`manifest ${manifestPath}: ${v.result.reason}`);

  // Parse exactly the bytes whose signature was just checked.
  const bytes = new Uint8Array(readFileSync(manifestPath));
  if (!bytesEqual(fingerprint(bytes), v.receipt!.file.hash)) throw new CliError(`${manifestPath} changed while it was being checked`);
  let check: FolderCheck;
  let signedAs: string;
  let total: number;
  try {
    const manifest = parseManifest(new TextDecoder().decode(bytes));
    signedAs = manifest.folder;
    total = manifest.files.length;
    if (!opts.json) log(s.dim(`Checking ${plural(total, 'file')}…`));
    check = await checkFolder(folder, manifest);
  } catch (e) {
    if (e instanceof ManifestError) return fail(`manifest ${manifestPath}: ${e.message}`);
    throw e;
  }
  const matches = folderMatches(check);
  const revoked = v.revokedBy.length > 0;

  if (opts.json) {
    log(
      JSON.stringify(
        {
          folder,
          manifest: manifestPath,
          ...verificationJson(v),
          valid: matches,
          signatureValid: true,
          ...(matches ? {} : { reason: 'the folder does not match its signed manifest' }),
          files: { signed: total, unchanged: check.unchanged, changed: check.changed, missing: check.missing, added: check.added, notChecked: check.excluded },
        },
        null,
        2,
      ),
    );
    return matches ? exitCode(v) : 1;
  }

  const word = !matches ? 'CHANGED' : revoked ? 'REVOKED' : 'VALID';
  log(`${status(s, matches && !revoked, word)}  ${s.bold(clean(folder))}`);
  if (!matches) log(s.red('  The signature is genuine, but the folder is not as it was when it was signed.'));
  if (revoked) printRevokedNote(v, log, s);
  log('');
  const counts = [
    `${check.unchanged.toLocaleString('en-US')} of ${plural(total, 'signed file')} unchanged`,
    ...(check.changed.length ? [`${check.changed.length} changed`] : []),
    ...(check.missing.length ? [`${check.missing.length} missing`] : []),
    ...(check.added.length ? [`${check.added.length} added`] : []),
  ];
  log(row(s, 'contents', counts.join(', ')));
  for (const [label, list] of [['changed', check.changed], ['missing', check.missing], ['added', check.added]] as const) {
    list.slice(0, MAX_LISTED).forEach((p, i) => log(row(s, i === 0 ? label : '', s.red(clean(p)))));
    if (list.length > MAX_LISTED) log(row(s, '', s.dim(`… and ${list.length - MAX_LISTED} more (--json lists them all)`)));
  }
  if (check.excluded.length > 0) log(row(s, 'not checked', `${listShort(check.excluded)} ${s.dim('(left out by the signer)')}`));
  if (signedAs !== basename(resolve(folder))) log(row(s, 'signed as', clean(signedAs)));
  printDetails(v, log, s);
  log('');
  if (matches && !revoked) log(s.dim('These files existed byte for byte and were signed by this account no later than this time.'));
  return matches ? exitCode(v) : 1;
}

/** Longest list of differing files printed in the terminal. */
const MAX_LISTED = 20;

export function exitCode(v: Verification): number {
  if (!v.result.valid) return 1;
  return v.revokedBy.length > 0 ? 4 : 0;
}

/** Receipts are small; certificates are one page. Anything bigger is refused. */
const MAX_RECEIPT_BYTES = 20 * 1024 * 1024;

export async function runVerification(
  filePath: string,
  receiptArg: string | undefined,
  cfgIn: Config,
  opts: { skipRevocationCheck?: boolean; skipIdentityCheck?: boolean } = {},
): Promise<Verification> {
  const receiptPath = receiptArg ?? filePath + RECEIPT_SUFFIX;
  if (!existsSync(filePath)) throw new CliError(`no such file: ${filePath}`);
  if (statSync(filePath).isDirectory()) {
    throw new CliError(`${filePath} is a folder. For its certificate, use its manifest: ${manifestPathFor(filePath)}`);
  }
  if (!existsSync(receiptPath)) {
    throw new CliError(`no receipt found at ${receiptPath} (use --receipt <path>)`);
  }
  const { sha512, size: fileSize } = await hashFile(filePath);
  const empty = {
    filePath,
    receiptPath,
    fileSize,
    revokedBy: [] as Revocation[],
    revocationCheck: 'not-applicable' as const,
    identities: [] as IdentityStatus[],
    identityCheck: 'not-applicable' as const,
    nodes: cfgIn.algodUrls.length,
  };

  let receiptText: string;
  try {
    receiptText = await readReceiptText(receiptPath);
  } catch (e) {
    return { ...empty, result: { valid: false, reason: `receipt ${receiptPath}: ${(e as Error).message}` } };
  }
  let receipt: Receipt;
  try {
    receipt = parseReceipt(receiptText);
  } catch (e) {
    if (!(e instanceof ReceiptError)) throw e;
    return { ...empty, receiptText, result: { valid: false, reason: `receipt ${receiptPath}: ${e.message}` } };
  }

  // Follow the receipt's network (unless --network says otherwise).
  const cfg = forNetwork(cfgIn, receipt.network);
  try {
    const online = await verifyOnline({ sha512 }, receipt, {
      sources: chainSources(cfg),
      skipRevocationCheck: opts.skipRevocationCheck,
      identity: opts.skipIdentityCheck ? false : nodeIdentityEnv,
    });
    return { ...empty, ...online, network: receipt.network, receipt, receiptText, nodes: online.nodes };
  } catch (e) {
    if (e instanceof UnavailableError) {
      const hint = /revocation|candidate/.test(e.message)
        ? '\nUse --skip-revocation-check to verify without the revocation check (the result will say so).'
        : '';
      throw new CliError(`could not complete the verification: ${e.message}${hint}`);
    }
    throw e;
  }
}

/** A receipt is a .stele.json file, or a Stele PDF certificate that embeds one. */
async function readReceiptText(path: string): Promise<string> {
  if (statSync(path).size > MAX_RECEIPT_BYTES) throw new Error(`file is larger than ${MAX_RECEIPT_BYTES / 1024 / 1024} MiB`);
  const bytes = new Uint8Array(readFileSync(path));
  const isPdf = bytes.length > 4 && new TextDecoder().decode(bytes.subarray(0, 5)) === '%PDF-';
  if (!isPdf) return new TextDecoder().decode(bytes);
  let text: string | undefined;
  try {
    text = await receiptFromPdf(bytes);
  } catch (e) {
    throw new Error(`cannot read the PDF: ${(e as Error).message}`);
  }
  if (text === undefined) throw new Error('this PDF has no embedded Stele receipt');
  return text;
}

export function printVerification(v: Verification, log: (line: string) => void, s: Style): void {
  const r = v.result;
  if (!r.valid) {
    log(`${status(s, false, 'INVALID')}  ${clean(v.filePath)}`);
    log(row(s, 'reason', clean(r.reason)));
    return;
  }
  const revoked = v.revokedBy.length > 0;
  log(`${revoked ? status(s, false, 'REVOKED') : status(s, true, 'VALID')}  ${s.bold(clean(v.filePath))}`);
  if (revoked) printRevokedNote(v, log, s);
  log('');
  printDetails(v, log, s);
  log('');
  if (!revoked) log(s.dim('The file existed byte for byte and was signed by this account no later than this time.'));
}

function printRevokedNote(v: Verification, log: (line: string) => void, s: Style): void {
  log(s.red('  The signature is genuine, but the signer has since revoked signatures made after'));
  log(s.red(`  round ${v.revokedBy[0]!.revokeAfter}. Treat this one as no longer endorsed by them.`));
}

/** Who signed, how and when: the rows shared by files and folders. */
function printDetails(v: Verification, log: (line: string) => void, s: Style): void {
  const r = v.result;
  if (!r.valid) return;
  const nodes = `${v.nodes} algod node${v.nodes > 1 ? 's' : ''}`;
  log(row(s, 'signer', r.signer));
  printIdentities(v, log, s);
  if (r.authorizer) log(row(s, 'auth key', `${r.authorizer} ${s.dim('(rekeyed account)')}`));
  log(row(s, 'signature', `Falcon-1024 ${s.dim(`· verified locally against the raw block (${nodes})`)}`));
  if (r.timestamp) log(row(s, 'time', `${fmtTime(r.timestamp)} ${s.dim(`· round ${r.round}`)}`));
  else log(row(s, 'round', String(r.round)));
  if (v.network) log(row(s, 'network', NETWORK_LABEL[v.network]));
  log(row(s, 'txid', r.txid));
  if (r.tag !== undefined) log(row(s, 'tag', `${clean(r.tag)} ${s.dim('(set by the signer)')}`));
  if (r.n > 1) log(row(s, 'batch', `file ${(v.receipt?.merkle.index ?? 0) + 1} of ${r.n} signed in this transaction`));
  for (const rv of v.revokedBy) {
    log(row(s, 'revoked', s.red(`after round ${rv.revokeAfter} ${s.dim(`· revocation ${rv.txid} in round ${rv.round}`)}`)));
  }
  if (v.revocationCheck === 'skipped') log(row(s, 'warning', s.yellow('revocations were not checked (--skip-revocation-check)')));
  for (const w of r.warnings) log(row(s, 'warning', s.yellow(clean(w))));
}

/** Identity lines: confirmed links first, then unconfirmed claims, clearly marked. */
export function printIdentities(
  v: Pick<Verification, 'identities' | 'identityCheck' | 'identityError'>,
  log: (l: string) => void,
  s: Style,
): void {
  if (v.identityCheck === 'unavailable') {
    log(row(s, 'identity', s.yellow(`could not be checked: ${clean(v.identityError ?? 'unknown error')}`)));
    return;
  }
  if (v.identityCheck !== 'checked') return;
  if (v.identities.length === 0) {
    log(row(s, 'identity', s.dim('none declared by this address')));
    return;
  }
  const sorted = [...v.identities].sort((a, b) => order(a) - order(b));
  sorted.forEach((i, k) => {
    const label = clean(identityLabel(i.ref));
    const declared = `declared on-chain ${i.declaredAt ? fmtDate(i.declaredAt) : `in round ${i.round}`}`;
    let text: string;
    if (i.confirmation.status === 'confirmed') {
      const since = i.confirmation.since ? `, since ${fmtDate(i.confirmation.since)}` : '';
      text = `${s.ok ? s.ok + ' ' : ''}${s.bold(label)} ${s.dim(`· confirmed: ${clean(i.confirmation.detail)}${since}; ${declared}`)}`;
    } else if (i.confirmation.status === 'not-confirmed') {
      text = `${s.warn ? s.warn + ' ' : ''}${label} ${s.yellow('NOT confirmed')} ${s.dim(`· claimed by the signer only; ${clean(i.confirmation.detail)}`)}`;
    } else {
      text = `${label} ${s.yellow('could not be confirmed')} ${s.dim(`· ${clean(i.confirmation.detail)}`)}`;
    }
    log(row(s, k === 0 ? 'identity' : '', text));
  });
}

function order(i: IdentityStatus): number {
  return i.confirmation.status === 'confirmed' ? 0 : i.confirmation.status === 'unavailable' ? 1 : 2;
}

function fmtTime(d: Date): string {
  const iso = d.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}

function fmtDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
