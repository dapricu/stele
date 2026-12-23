import algosdk from 'algosdk';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import {
  ManifestError,
  RECEIPT_SUFFIX,
  ReceiptError,
  UnavailableError,
  bytesEqual,
  fingerprint,
  folderMatches,
  parseManifest,
  parseReceipt,
  toHex,
  verifyOnline,
  type IdentityStatus,
  type NetworkName,
  type Receipt,
  type Revocation,
  type VerifyResult,
} from '@stele/core';
import { CliError, nodeIdentityEnv } from './chain.js';
import { chainSources, forNetwork, type Config } from './config.js';
import { hashFile } from './files.js';
import { checkFolder, manifestPathFor, type FolderCheck } from './folder.js';
import { checkLog, hasLog, intactAnchors, logPathFor, type LogCheck } from './logfile.js';
import { receiptFromPdf } from './pdf.js';
import { receiptsFor } from './receipts.js';

/**
 * Everything Stele can say about a file or a folder: each signature next to
 * it, the contents of a folder, and the log of a file that grows. No output
 * here: `verify` prints it and `report` turns it into a PDF.
 */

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
  /** The receipt covers the log as it was at this anchor, not all of the file. */
  atAnchor?: number;
}

/** The beginning of a log, as an anchor signed it, and still the same in the file. */
export interface EarlierState {
  seq: number;
  size: number;
  hash: Uint8Array;
}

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
  opts: { skipRevocationCheck?: boolean; skipIdentityCheck?: boolean; earlierStates?: readonly EarlierState[] } = {},
): Promise<Verification> {
  const receiptPath = receiptArg ?? filePath + RECEIPT_SUFFIX;
  if (!existsSync(filePath)) throw new CliError(`no such file: ${filePath}`);
  if (statSync(filePath).isDirectory()) {
    throw new CliError(`${filePath} is a folder. For its certificate, use its manifest: ${manifestPathFor(filePath)}`);
  }
  if (!existsSync(receiptPath)) {
    throw new CliError(`no receipt found at ${receiptPath} (use --receipt <path>)`);
  }
  let { sha512, size: fileSize } = await hashFile(filePath);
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

  // A log grows after it is signed: the receipt may cover what it held at an anchor.
  const state = bytesEqual(sha512, receipt.file.hash) ? undefined : opts.earlierStates?.find((e) => bytesEqual(e.hash, receipt.file.hash));
  if (state) ({ hash: sha512, size: fileSize } = state);

  // Follow the receipt's network (unless --network says otherwise).
  const cfg = forNetwork(cfgIn, receipt.network);
  try {
    const online = await verifyOnline({ sha512 }, receipt, {
      sources: chainSources(cfg),
      skipRevocationCheck: opts.skipRevocationCheck,
      identity: opts.skipIdentityCheck ? false : nodeIdentityEnv,
    });
    return { ...empty, ...online, fileSize, network: receipt.network, receipt, receiptText, nodes: online.nodes, ...(state ? { atAnchor: state.seq } : {}) };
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

/** One receipt next to the target, and what came of checking it. */
export interface SignatureCheck {
  receiptPath: string;
  v?: Verification;
  /** It covers a log up to this anchor, and that part of the log has changed since. */
  changedSince?: number;
  /** Why it could not be checked (network and the like). */
  unavailable?: string;
}

export interface TargetCheck {
  kind: 'file' | 'folder';
  path: string;
  signatures: SignatureCheck[];
  manifest?: {
    path: string;
    /** Name of the folder when it was signed. */
    signedAs?: string;
    total?: number;
    broken?: string;
    contents?: FolderCheck;
  };
  log?: LogCheck;
  expected?: Expected;
}

/** What the person checking already knows, from somewhere other than these files. */
export interface Expected {
  /** Accounts that must have signed (--signer). */
  signers: string[];
  /** The log it must be (--log-id), in lowercase hex. */
  logId?: string;
}

export interface TargetOptions {
  receipt?: string;
  manifest?: string;
  skipRevocationCheck?: boolean;
  skipIdentityCheck?: boolean;
  /** Longest acceptable time between anchors of a log, in milliseconds. */
  every?: number;
  expected?: Expected;
  /** Progress, for a terminal. */
  note?: (line: string) => void;
}

/** Manifests are read into memory; this allows roughly two million files. */
const MAX_MANIFEST_BYTES = 400 * 1024 * 1024;

/** Options --signer and --log-id. Whole values only: a few characters of an address are easy to imitate. */
export function parseExpected(signers: readonly string[] = [], logId?: string): Expected | undefined {
  if (signers.length === 0 && logId === undefined) return undefined;
  for (const a of signers) {
    // Exact spelling: the last character has spare bits that a decoder ignores.
    if (!algosdk.isValidAddress(a) || algosdk.Address.fromString(a).toString() !== a) throw new CliError(`--signer needs a full Algorand address of 58 characters, not ${JSON.stringify(a)}`);
  }
  const id = logId?.trim().toLowerCase();
  if (id !== undefined && !/^[0-9a-f]{64}$/.test(id)) throw new CliError('--log-id needs the whole id of the log: 64 hexadecimal characters');
  return { signers: [...new Set(signers)], ...(id !== undefined ? { logId: id } : {}) };
}

export async function checkTarget(path: string, cfg: Config, opts: TargetOptions): Promise<TargetCheck> {
  const t = await checkContents(path, cfg, opts);
  if (opts.expected?.logId !== undefined && !t.log) {
    throw new CliError(opts.receipt !== undefined ? '--log-id cannot be used with --receipt, which checks one signature and not the log' : `--log-id only applies to a file with a log (${logPathFor(path)} not found)`);
  }
  return opts.expected ? { ...t, expected: opts.expected } : t;
}

async function checkContents(path: string, cfg: Config, opts: TargetOptions): Promise<TargetCheck> {
  if (!existsSync(path)) throw new CliError(`no such file: ${path}`);
  if (statSync(path).isDirectory()) {
    if (opts.every !== undefined) throw new CliError('--every only applies to a file with a log');
    return checkFolderTarget(path, cfg, opts);
  }
  if (opts.manifest !== undefined) throw new CliError('--manifest only applies when verifying a folder');

  // With --receipt, only that signature is checked.
  const log = opts.receipt === undefined && hasLog(path) ? await checkLog(path, logPathFor(path), cfg, { ...opts, onProgress: progress(opts.note) }) : undefined;
  if (opts.every !== undefined && !log) throw new CliError(`--every only applies to a file with a log (${logPathFor(path)} not found)`);
  const receipts = opts.receipt !== undefined ? [opts.receipt] : receiptsFor(path);
  if (receipts.length === 0 && !log) throw new CliError(`no receipt found at ${path + RECEIPT_SUFFIX} (use --receipt <path>)`);
  // Only states that are still in the file, unchanged, may stand for it. The log
  // file just says how many bytes to look at; the hashes are of the file itself.
  const intact = log ? (log.chain?.anchors.slice(0, log.firstChanged) ?? []) : hasLog(path) ? await intactAnchors(path, logPathFor(path)) : [];
  const signatures = await checkReceipts(path, receipts, cfg, { ...opts, earlierStates: intact });
  if (log?.chain && log.firstChanged !== undefined) {
    for (const x of signatures) {
      const hash = x.v && !x.v.result.valid ? x.v.receipt?.file.hash : undefined;
      const seq = hash && log.chain.anchors.slice(log.firstChanged).find((a) => bytesEqual(a.hash, hash))?.seq;
      if (seq) x.changedSince = seq;
    }
  }
  return { kind: 'file', path, signatures, ...(log ? { log } : {}) };
}

async function checkReceipts(
  subject: string,
  receipts: string[],
  cfg: Config,
  opts: TargetOptions & { earlierStates?: readonly EarlierState[] },
): Promise<SignatureCheck[]> {
  const out: SignatureCheck[] = [];
  for (const receiptPath of receipts) {
    try {
      out.push({ receiptPath, v: await runVerification(subject, receiptPath, cfg, opts) });
    } catch (e) {
      // Alone, the error is the answer. Among others, one failure must not hide the rest.
      if (receipts.length === 1 || !(e instanceof CliError)) throw e;
      out.push({ receiptPath, unavailable: e.message });
    }
  }
  return out;
}

/**
 * A folder: first that its manifest was signed, then that the folder holds
 * exactly the files the manifest lists.
 */
async function checkFolderTarget(folder: string, cfg: Config, opts: TargetOptions): Promise<TargetCheck> {
  const path = opts.manifest ?? manifestPathFor(folder);
  if (!existsSync(path)) {
    throw new CliError(`no manifest found at ${path}. If this folder was signed with Stele, give its manifest with --manifest <path>.`);
  }
  if (statSync(path).size > MAX_MANIFEST_BYTES) throw new CliError(`${path} is too large to be read`);
  const receipts = opts.receipt !== undefined ? [opts.receipt] : receiptsFor(path);
  if (receipts.length === 0) throw new CliError(`no receipt found at ${path + RECEIPT_SUFFIX} (use --receipt <path>)`);
  const signatures = await checkReceipts(path, receipts, cfg, opts);
  const signed = signatures.find((x) => x.v?.result.valid);
  const out: TargetCheck = { kind: 'folder', path: folder, signatures, manifest: { path } };
  if (!signed) return out; // nobody signed this list: comparing with it would say nothing

  // Parse exactly the bytes whose signature was just checked.
  const bytes = new Uint8Array(readFileSync(path));
  if (!bytesEqual(fingerprint(bytes), signed.v!.receipt!.file.hash)) throw new CliError(`${path} changed while it was being checked`);
  try {
    const manifest = parseManifest(new TextDecoder().decode(bytes));
    opts.note?.(`Checking ${manifest.files.length.toLocaleString('en-US')} ${manifest.files.length === 1 ? 'file' : 'files'}…`);
    out.manifest = { path, signedAs: manifest.folder, total: manifest.files.length, contents: await checkFolder(folder, manifest) };
  } catch (e) {
    if (!(e instanceof ManifestError)) throw e;
    out.manifest = { path, broken: e.message };
  }
  return out;
}

/** Say how a long check is going, a few times and not once per anchor. */
function progress(note: TargetOptions['note']): ((done: number, total: number) => void) | undefined {
  if (!note) return undefined;
  return (done, total) => {
    if (total < 100) return;
    const step = Math.ceil(total / 5);
    if (done % step === 0 && done < total) note(`Checking anchors… ${done} of ${total}`);
  };
}

export type State = 'VALID' | 'INVALID' | 'CHANGED' | 'INCOMPLETE' | 'UNEXPECTED' | 'NOT CHECKED' | 'REVOKED';

export interface Outcome {
  state: State;
  /** Exit code: 0 valid, 1 not as signed, 2 could not be checked, 4 revoked. */
  code: number;
  /** One sentence for anything but VALID. */
  reason?: string;
}

const CODES: Record<State, number> = { VALID: 0, INVALID: 1, CHANGED: 1, INCOMPLETE: 1, UNEXPECTED: 1, 'NOT CHECKED': 2, REVOKED: 4 };
/** When several things are wrong, the worst one is the answer. */
const WORST_FIRST: State[] = ['INVALID', 'CHANGED', 'INCOMPLETE', 'UNEXPECTED', 'NOT CHECKED', 'REVOKED', 'VALID'];

const outcome = (state: State, reason?: string): Outcome => ({ state, code: CODES[state], ...(reason ? { reason } : {}) });

export function signatureOutcome(x: SignatureCheck): Outcome {
  if (!x.v) return outcome('NOT CHECKED', x.unavailable);
  if (x.changedSince !== undefined) return outcome('CHANGED', `it covers the log up to anchor ${x.changedSince}, and that part has changed since`);
  if (!x.v.result.valid) return outcome('INVALID', x.v.result.reason);
  if (x.v.revokedBy.length > 0) return outcome('REVOKED', `the signer has since revoked signatures made after round ${x.v.revokedBy[0]!.revokeAfter}`);
  return outcome('VALID');
}

export function logOutcome(l: LogCheck): Outcome {
  if (l.broken) return outcome('INVALID', `log file ${l.path}: ${l.broken}`);
  const o = l.online;
  const bad = o?.anchors.find((a) => a.problem);
  if (bad) return outcome('INVALID', `anchor ${bad.seq} of the log: ${bad.problem}`);
  if (o && o.conflicts.length > 0) {
    return outcome('INVALID', `the signer published two different versions of anchor ${o.conflicts[0]!.seq} of this log (the other one is transaction ${o.conflicts[0]!.txid})`);
  }
  if (l.firstChanged !== undefined) {
    return outcome('CHANGED', l.shortened ? 'the file is shorter than when it was last anchored' : `what anchor ${l.firstChanged + 1} signed is no longer the same`);
  }
  if (!o) return outcome('NOT CHECKED', l.unavailable);
  if (o.newer.length > 0) {
    return outcome('INCOMPLETE', `the log has later anchors on-chain, up to number ${o.newer.at(-1)!.seq}, that this copy does not include`);
  }
  const revoked = o.anchors.find((a) => a.revoked);
  if (revoked) return outcome('REVOKED', `the signer has since revoked its signatures from anchor ${revoked.seq} on`);
  return outcome('VALID');
}

/**
 * Is this what was expected, and not something else that is also validly
 * signed? Every account named must have signed, and a log must be the one
 * named and be kept by one of those accounts: an auditor's signature next to a
 * log says nothing about who writes in it. Undefined if there is nothing to say.
 */
export function unexpected(t: TargetCheck): string | undefined {
  if (!t.expected) return undefined;
  const { signers, logId } = t.expected;
  const chain = t.log?.chain;
  if (logId !== undefined && chain && toHex(chain.id) !== logId) return `it is a different log, with id ${toHex(chain.id)}`;
  if (signers.length === 0) return undefined;
  if (chain && !signers.includes(chain.signer)) return `the log is kept by ${chain.signer}, not by an account you named`;
  // What could not be checked is reported as that, not as a missing signature.
  if (t.signatures.some((x) => !x.v) || t.log?.unavailable) return undefined;
  const signed = new Set(t.signatures.flatMap((x) => (x.v!.result.valid ? [x.v!.result.signer] : [])));
  if (t.log && logOutcome(t.log).state !== 'INVALID' && chain) signed.add(chain.signer);
  const missing = signers.filter((a) => !signed.has(a));
  return missing.length > 0 ? `there is no valid signature by ${missing.join(' or ')}` : undefined;
}

export function targetOutcome(t: TargetCheck): Outcome {
  // The log first: for the same state, its reason explains the others.
  const all = [...(t.log ? [logOutcome(t.log)] : []), ...t.signatures.map(signatureOutcome)];
  if (t.manifest?.broken) all.push(outcome('INVALID', `manifest ${t.manifest.path}: ${t.manifest.broken}`));
  if (t.manifest?.contents && !folderMatches(t.manifest.contents)) all.push(outcome('CHANGED', 'the folder does not match its signed manifest'));
  const surprise = unexpected(t);
  if (surprise) all.push(outcome('UNEXPECTED', surprise));
  for (const state of WORST_FIRST) {
    const found = all.find((o) => o.state === state);
    if (found) return found;
  }
  return outcome('NOT CHECKED', 'nothing to check');
}

/** Name to show for the folder if it is not the one it was signed with. */
export function renamedFrom(t: TargetCheck): string | undefined {
  const name = t.manifest?.signedAs;
  return name !== undefined && name !== basename(resolve(t.path)) ? name : undefined;
}
