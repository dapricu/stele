import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import {
  ChainReader,
  LOG_ID_LENGTH,
  LOG_VERSION,
  LogError,
  UnavailableError,
  bytesEqual,
  encodeLogNote,
  findLogAnchors,
  generateSalt,
  logRoots,
  parseLogChain,
  serializeLogChain,
  toHex,
  type LogAnchor,
  type LogChain,
} from '@stele/core';
import { CliError } from './chain.js';
import { chainSources, type Config } from './config.js';
import { isSteleArtifact } from './files.js';
import { hashPrefixes, logPathFor, readLogChain } from './logfile.js';
import { keyDescription, openSigningContext, sendSelfPayment, signingAddress } from './submit.js';
import { clean, plural, row, type Style } from './ui.js';

export interface LogOptions {
  /** Anchor even if nothing was added (--always). */
  always?: boolean;
  yes?: boolean;
  log: (line: string) => void;
  style: Style;
}

/** Written before a transaction is sent, so that no crash can lose its salt. */
interface Pending {
  /** Last round in which the transaction could still be confirmed. */
  expires: number;
  chain: LogChain;
}

/**
 * Anchor a file that only grows (README: Protocol > Logs). Refuses to sign if
 * anything already anchored has changed, or if this log was continued
 * somewhere else: two versions of one anchor could never be explained away.
 */
export async function logCommand(file: string, cfg: Config, opts: LogOptions): Promise<number> {
  const { log, style: s } = opts;
  if (!existsSync(file)) throw new CliError(`no such file: ${file}`);
  if (!statSync(file).isFile()) throw new CliError(`${file} is not a file. A log is one file that grows; to sign a folder use stele sign.`);
  if (isSteleArtifact(basename(file))) throw new CliError(`${file} was written by Stele; give the file it belongs to`);
  const path = logPathFor(file);
  const pendingPath = path + '.pending';

  let chain = existsSync(path) ? open(path, () => readLogChain(path)) : undefined;
  const pending = existsSync(pendingPath) ? open(pendingPath, () => readPending(pendingPath)) : undefined;
  const existing = chain ?? pending?.chain;
  if (existing) {
    if (existing.network !== cfg.network) {
      throw new CliError(`this log is on ${existing.network}, but this command is for ${cfg.network}. Add --network ${existing.network}.`);
    }
    const sender = signingAddress(cfg);
    if (sender !== undefined && sender !== existing.signer) {
      throw new CliError(
        `this log belongs to ${existing.signer}, and only that account can continue it (you would sign as ${sender}). ` +
          'To add your own signature to what it contains now, use stele sign.',
      );
    }
  }

  // Where is this log on-chain? Also settles a transaction left halfway.
  if (existing) {
    const reader = new ChainReader(chainSources(cfg));
    const known = new Set((chain?.anchors ?? []).map((a) => a.txid));
    const lastRound = chain?.anchors.at(-1)!.round ?? 0;
    const { others, listed, indexerRound } = await online(() => findLogAnchors(reader, existing.signer, existing.id, known, lastRound));
    const behind = [...known].filter((id) => !listed.has(id)).length;
    if (behind > 0) {
      throw new CliError('the indexer does not show the latest anchors of this log yet. Nothing was signed; try again in a minute.');
    }
    let unexplained = others;
    if (pending) {
      const sent = pending.chain.anchors.at(-1)!;
      const found = others.find((o) => o.txid === sent.txid);
      if (found) {
        sent.round = found.round;
        writeFileSync(pendingPath, serializeLogChain(pending.chain));
        renameSync(pendingPath, path);
        chain = pending.chain;
        unexplained = others.filter((o) => o !== found);
        log(s.dim(`Anchor ${sent.seq} from the previous run was confirmed in round ${found.round}; the log file is now up to date.`));
      } else if (indexerRound > pending.expires) {
        unlinkSync(pendingPath);
        log(s.dim('The transaction of the previous run never went through; starting again.'));
      } else {
        throw new CliError(
          `the previous anchor (transaction ${sent.txid}) may still be confirmed. Nothing was signed; try again in a few minutes. ` +
            `If the message stays for over an hour, check that the indexer is up to date.`,
        );
      }
    }
    if (unexplained.length > 0) {
      const o = unexplained.at(-1)!;
      throw new CliError(
        `this log was continued somewhere else: anchor ${o.seq} (transaction ${o.txid}) is on-chain but not in ${path}. ` +
          'Nothing was signed. Use the latest copy of the log file.',
      );
    }
  }

  // Only what is in the file now: it may keep growing while this runs.
  const size = statSync(file).size;
  if (size === 0 && !chain) throw new CliError(`${file} is empty: there is nothing to anchor yet`);
  const sizes = (chain?.anchors ?? []).map((a) => a.size);
  const last = chain?.anchors.at(-1);
  const { states } = await hashPrefixes(file, last && size < last.size ? sizes : [...sizes, size]);
  const bad = (chain?.anchors ?? []).findIndex((a, i) => !states[i]!.hash || !bytesEqual(states[i]!.hash!, a.hash));
  if (bad !== -1) {
    log(`${s.bold(s.red('CHANGED'))}  ${clean(file)}`);
    log(s.red(`  What anchor ${bad + 1} signed is no longer the same, so nothing was signed.`));
    log(s.dim(`  A log can only grow at the end. See what changed with: stele verify "${clean(file)}"`));
    return 1;
  }
  if (last && size === last.size && !opts.always) {
    log(`Nothing was added to ${s.bold(clean(file))} since anchor ${last.seq}; nothing to sign.`);
    log(s.dim('  To record that nothing changed until now, add --always.'));
    return 0;
  }

  const ctx = await openSigningContext(cfg, { log, style: s, yes: opts.yes });
  if (existing && ctx.sender !== existing.signer) throw new CliError(`this log belongs to ${existing.signer}`);
  const seq = (last?.seq ?? 0) + 1;
  const anchor: LogAnchor = { seq, txid: '', round: 0, size, hash: states.at(-1)!.hash!, salt: generateSalt() };
  const next: LogChain = {
    v: LOG_VERSION,
    network: ctx.network,
    signer: ctx.sender,
    id: chain?.id ?? crypto.getRandomValues(new Uint8Array(LOG_ID_LENGTH)),
    file: { name: basename(file) },
    anchors: [...(chain?.anchors ?? []), anchor],
  };
  const newLines = states.at(-1)!.lines - (last ? states.at(-2)!.lines : 0);
  log('');
  log(`${s.bold('Anchoring')} ${clean(file)}`);
  log('');
  log(row(s, 'anchor', `${seq}${seq === 1 ? s.dim(' (this starts a new log)') : ''}`));
  log(row(s, 'covers', `${plural(size, 'byte')} ${s.dim(`· ${plural(size - (last?.size ?? 0), 'byte')}, ${plural(newLines, 'line')} new`)}`));
  log(row(s, 'log id', toHex(next.id)));
  log(row(s, 'signer', ctx.sender));
  log(row(s, 'key', keyDescription(ctx, s)));

  const note = encodeLogNote({ log: next.id, root: logRoots(next).at(-1)!, seq });
  const { round } = await sendSelfPayment(ctx, note, log, s, {
    beforeSubmit: (id, expires) => {
      anchor.txid = id;
      writeFileSync(pendingPath, JSON.stringify({ expires, chain: serializeLogChain(next) }), { flag: 'wx' });
    },
    onRejected: () => existsSync(pendingPath) && unlinkSync(pendingPath),
    notConfirmedHint: () => 'Run the same command again in a few minutes: it picks up where this left off.',
  });
  anchor.round = round;
  writeFileSync(pendingPath, serializeLogChain(next));
  renameSync(pendingPath, path); // replaces the previous version in one step
  log(row(s, 'log file', clean(path)));
  log('');
  log(`${s.ok ? s.ok + ' ' : ''}${s.bold('Anchored.')} ${s.dim('Keep the log file next to the file, and run this again whenever it grows.')}`);
  if (seq === 1) {
    log(s.dim('  Give the log id to whoever will audit this: it stops anyone from presenting a different log later.'));
  }
  return 0;
}

function readPending(path: string): Pending {
  const text = readFileSync(path, 'utf8');
  let o: any;
  try {
    o = JSON.parse(text);
  } catch {
    throw new LogError('not valid JSON');
  }
  // Already confirmed, but the program stopped before renaming it.
  if (o && typeof o === 'object' && 'stele-log' in o) return { expires: Infinity, chain: parseLogChain(text) };
  if (typeof o?.expires !== 'number' || typeof o.chain !== 'string') throw new LogError('not a pending Stele log file');
  return { expires: o.expires, chain: parseLogChain(o.chain) };
}

function open<T>(path: string, read: () => T): T {
  try {
    return read();
  } catch (e) {
    if (e instanceof LogError) throw new CliError(`${path}: ${e.message}`);
    throw e;
  }
}

async function online<T>(ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (e) {
    if (e instanceof UnavailableError) throw new CliError(`cannot check this log on-chain, so nothing was signed: ${e.message}`);
    throw e;
  }
}
