import { MANIFEST_SUFFIX, folderMatches, identityLabel, toHex, type IdentityStatus, type LogAnchor } from '@stele/core';
import { NETWORK_LABEL } from './chain.js';
import {
  checkTarget,
  logOutcome,
  renamedFrom,
  signatureOutcome,
  targetOutcome,
  unexpected,
  type Expected,
  type Outcome,
  type TargetCheck,
  type TargetOptions,
  type Verification,
} from './check.js';
import type { Config } from './config.js';
import type { FolderCheck } from './folder.js';
import { fmtDuration, type LogCheck } from './logfile.js';
import { clean, listShort, plural, row, status, type Style } from './ui.js';

export interface VerifyOptions extends Omit<TargetOptions, 'note'> {
  json?: boolean;
  log: (line: string) => void;
  style: Style;
}

/**
 * Exit codes: 0 valid, 1 not as it was signed, 2 could not check (I/O,
 * network, config, disagreeing nodes, incomplete revocation search), 4 valid
 * but revoked by the signer. With several signatures, the worst one decides.
 */
export async function verifyCommand(path: string, cfg: Config, opts: VerifyOptions): Promise<number> {
  const { log, style: s } = opts;
  const t = await checkTarget(path, cfg, { ...opts, ...(opts.json ? {} : { note: (line: string) => log(s.dim(line)) }) });
  const result = targetOutcome(t);
  if (opts.json) {
    log(JSON.stringify(targetJson(t, result), null, 2));
    return result.code;
  }
  const only = t.signatures.length === 1 && !t.log ? t.signatures[0]!.v : undefined;
  if (t.kind === 'file' && only && !t.expected) {
    printVerification(only, log, s);
    if (only.result.valid && path.endsWith(MANIFEST_SUFFIX)) {
      log(s.yellow('This checked the signed list only, not the files in it. To check them: stele verify <folder>'));
    }
  } else {
    printTarget(t, result, only, log, s);
  }
  return result.code;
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

/**
 * One signature: the same fields as always. A folder, a log or several
 * signatures add their own; `valid` and `reason` then speak for all of it.
 */
function targetJson(t: TargetCheck, result: Outcome) {
  const first = t.signatures[0]?.v;
  const checks = t.signatures.map((x) => (x.v ? verificationJson(x.v) : { receipt: x.receiptPath, valid: false, checked: false, reason: x.unavailable }));
  if (t.kind === 'file' && !t.log && !t.expected && first && checks.length === 1) return checks[0];
  const m = t.manifest;
  const { reason: _, ...shared } = checks.length === 1 ? { reason: undefined, ...checks[0] } : { reason: undefined };
  return {
    ...(t.kind === 'folder' ? { folder: t.path, manifest: m!.path } : {}),
    ...shared,
    ...(t.kind === 'file' ? { file: t.path } : {}),
    valid: result.code === 0 || result.code === 4,
    state: result.state,
    ...(result.reason ? { reason: result.reason } : {}),
    revoked: result.state === 'REVOKED',
    ...(t.expected ? { expected: { ...t.expected, met: unexpected(t) === undefined && result.state !== 'NOT CHECKED' } } : {}),
    ...(t.signatures.length > 0 ? { signatureValid: t.signatures.every((x) => x.v?.result.valid) } : {}),
    ...(checks.length > 1 ? { signatures: checks } : {}),
    ...(m?.contents
      ? {
          files: {
            signed: m.total,
            unchanged: m.contents.unchanged,
            changed: m.contents.changed,
            missing: m.contents.missing,
            added: m.contents.added,
            notChecked: m.contents.excluded,
          },
        }
      : {}),
    ...(t.log ? { log: logJson(t.log) } : {}),
  };
}

function logJson(l: LogCheck) {
  const result = logOutcome(l);
  const o = l.online;
  return {
    path: l.path,
    state: result.state,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(l.chain ? { id: toHex(l.chain.id), signer: l.chain.signer, network: l.chain.network } : {}),
    ...(l.firstChanged !== undefined ? { firstChangedAnchor: l.firstChanged + 1, changedLines: l.changedLines } : {}),
    ...(l.added ? { notAnchored: l.added } : {}),
    ...(l.longestGap ? { longestGap: { seconds: l.longestGap.ms / 1000, afterAnchor: l.longestGap.after } } : {}),
    ...(l.late.length ? { lateAfterAnchors: l.late.map((g) => g.after) } : {}),
    ...(l.stale !== undefined ? { stale: l.stale } : {}),
    ...(o
      ? {
          completenessCheck: o.completenessCheck,
          newer: o.newer.map(({ seq, txid, round }) => ({ seq, txid, round })),
          conflicts: o.conflicts.map(({ seq, txid, round }) => ({ seq, txid, round })),
          revocations: o.revokedBy,
          identityCheck: o.identityCheck,
          identities: o.identities.map((i) => ({ identity: i.ref.id, ...i.confirmation })),
          anchors: o.anchors.map((a, i) => ({
            seq: a.seq,
            txid: a.txid,
            round: a.round,
            ...(a.timestamp ? { timestamp: a.timestamp } : {}),
            size: a.size,
            unchanged: l.firstChanged === undefined || i < l.firstChanged,
            revoked: a.revoked,
            ...(a.problem ? { problem: a.problem } : {}),
          })),
        }
      : {}),
  };
}

/** A folder, a log, or anything with several signatures. */
function printTarget(t: TargetCheck, result: Outcome, only: Verification | undefined, log: (line: string) => void, s: Style): void {
  log(`${status(s, result.state === 'VALID', result.state)}  ${s.bold(clean(t.path))}`);
  const contents = t.manifest?.contents;
  if (contents && !folderMatches(contents) && result.state === 'CHANGED') {
    log(s.red('  The signature is genuine, but the folder is not as it was when it was signed.'));
  } else if (only && result.state === 'REVOKED') {
    printRevokedNote(only, log, s);
  } else if (result.reason) {
    log(row(s, 'reason', s.red(clean(result.reason))));
  }
  const surprise = unexpected(t);
  if (surprise && result.state !== 'UNEXPECTED') log(row(s, 'also', s.red(clean(surprise))));
  if (t.signatures.length > 0 && !t.signatures.some((x) => x.v?.result.valid) && !t.log) {
    for (const x of t.signatures.slice(1)) log(row(s, '', s.red(`${clean(x.receiptPath)}: ${clean(signatureOutcome(x).reason ?? '')}`)));
    return;
  }
  log('');
  if (t.expected && !surprise && result.code !== 2) log(row(s, 'expected', `${describeExpected(t.expected)} ${s.dim('(as you asked)')}`));
  if (contents) printContents(t, contents, log, s);
  if (t.log) printLog(t.log, log, s);
  if (only) {
    if (t.log) log('');
    printDetails(only, log, s);
  } else {
    if (t.signatures.length > 0) {
      const signers = new Set(t.signatures.flatMap((x) => (x.v?.result.valid ? [x.v.result.signer] : [])));
      log(row(s, 'signatures', `${t.signatures.length}${signers.size > 0 ? `, by ${plural(signers.size, 'account')}` : ''}`));
    }
    t.signatures.forEach((x, i) => {
      const o = signatureOutcome(x);
      log('');
      log(`  ${s.bold(`Signature ${i + 1}`)}  ${status(s, o.state === 'VALID', o.state)}  ${s.dim(clean(x.receiptPath))}`);
      if (o.reason) log(row(s, 'reason', s.red(clean(o.reason))));
      if (x.v) printDetails(x.v, log, s);
    });
  }
  log('');
  if (result.state !== 'VALID') return;
  const several = t.signatures.length > 1;
  if (t.kind === 'folder') log(s.dim(`These files existed byte for byte and were signed by ${several ? 'each account' : 'this account'} no later than ${several ? 'its' : 'this'} time.`));
  else if (t.log) log(s.dim('Each part of the file existed, as it is now, no later than its anchor, and was signed by this account.'));
  else log(s.dim('The file existed byte for byte and was signed by each account no later than its time.'));
}

export function describeExpected(e: Expected): string {
  const parts = [...(e.signers.length ? [`signed by ${e.signers.length === 1 ? 'the account' : `all ${e.signers.length} accounts`} named`] : []), ...(e.logId ? ['the log with that id'] : [])];
  return parts.join(', and ');
}

function printContents(t: TargetCheck, check: FolderCheck, log: (line: string) => void, s: Style): void {
  const counts = [
    `${check.unchanged.toLocaleString('en-US')} of ${plural(t.manifest!.total!, 'signed file')} unchanged`,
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
  const before = renamedFrom(t);
  if (before !== undefined) log(row(s, 'signed as', clean(before)));
}

function printLog(l: LogCheck, log: (line: string) => void, s: Style): void {
  if (!l.chain) return;
  const o = l.online;
  const list = o?.anchors ?? [];
  const span = list.length > 0 && list[0]!.timestamp && list.at(-1)!.timestamp ? `, ${fmtDate(list[0]!.timestamp)} to ${fmtDate(list.at(-1)!.timestamp!)}` : '';
  log(row(s, 'log', `${plural(l.chain.anchors.length, 'anchor')}${span}`));
  log(row(s, 'contents', describeContents(l, list)));
  if (l.firstChanged !== undefined && l.firstChanged > 0) log(row(s, '', s.dim(`What was anchored before that (up to anchor ${l.firstChanged}) is unchanged.`)));
  if (l.added && l.added.bytes > 0) {
    log(row(s, 'not anchored', s.yellow(`${plural(l.added.bytes, 'byte')} (${plural(l.added.lines, 'line')}) added since the last anchor`)));
  }
  if (l.longestGap) log(row(s, 'longest gap', `${fmtDuration(l.longestGap.ms)} ${s.dim(`· between anchors ${l.longestGap.after} and ${l.longestGap.after + 1}`)}`));
  if (l.late.length > 0) {
    log(row(s, 'warning', s.yellow(`${plural(l.late.length, 'gap')} longer than expected, after ${l.late.length > 1 ? 'anchors' : 'anchor'} ${listShort(l.late.map((g) => String(g.after)), 10)}`)));
  }
  if (l.stale) log(row(s, 'warning', s.yellow(`nothing anchored since ${fmtTime(l.lastAt!)}, longer ago than expected`)));
  for (const c of o?.conflicts ?? []) log(row(s, 'conflict', s.red(`another anchor ${c.seq}: transaction ${c.txid}`)));
  for (const p of (o?.anchors ?? []).filter((a) => a.problem).slice(0, MAX_LISTED)) log(row(s, 'problem', s.red(`anchor ${p.seq}: ${clean(p.problem!)}`)));
  log(row(s, 'signer', l.chain.signer));
  if (o) printIdentities(o, log, s);
  if (o && !o.anchors.some((a) => a.problem)) {
    if (o.authorizer) log(row(s, 'auth key', `${o.authorizer} ${s.dim('(rekeyed account)')}`));
    log(row(s, 'signature', `Falcon-1024 ${s.dim(`· every anchor verified locally against its raw block (${plural(o.nodes, 'algod node')})`)}`));
  }
  log(row(s, 'network', NETWORK_LABEL[l.chain.network]));
  log(row(s, 'log id', toHex(l.chain.id)));
  if (o?.completenessCheck === 'skipped') {
    log(row(s, 'warning', s.yellow('did not look for revocations, nor for anchors missing from this copy (--skip-revocation-check)')));
  }
}

/** What happened to the anchored part of the file, in a sentence. */
export function describeContents(l: LogCheck, anchors: readonly (LogAnchor & { timestamp?: Date })[]): string {
  const covered = l.chain!.anchors.at(-1)!.size;
  if (l.firstChanged === undefined) return `unchanged: the ${plural(covered, 'byte')} anchored are as they were signed`;
  const at = anchors[l.firstChanged]?.timestamp;
  const [from, to] = l.changedLines!;
  const what = `what anchor ${l.firstChanged + 1} signed${at ? ` on ${fmtTime(at)}` : ''}`;
  return l.shortened && from > (l.whole?.lines ?? 0)
    ? `CHANGED: ${what} is missing from the end of the file`
    : `CHANGED: ${what} is different now, around ${from === to ? `line ${from}` : `lines ${from} to ${to}`}`;
}

/** Longest list of differing files printed in the terminal. */
const MAX_LISTED = 20;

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
  if (!revoked) {
    const what = v.atAnchor === undefined ? 'The file' : `The log, up to anchor ${v.atAnchor},`;
    log(s.dim(`${what} existed byte for byte and was signed by this account no later than this time.`));
    if (v.atAnchor !== undefined) log(s.dim('What was added later is not covered by it: check the whole log with stele verify, without --receipt.'));
  }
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
  if (v.atAnchor !== undefined) log(row(s, 'covers', `the log up to anchor ${v.atAnchor}`));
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

export function fmtTime(d: Date): string {
  const iso = d.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}

export function fmtDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
