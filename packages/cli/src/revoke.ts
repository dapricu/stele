import { encodeRevocationNote } from '@stele/core';
import { CliError } from './chain.js';
import type { Config } from './config.js';
import { confirmTyped } from './prompt.js';
import { keyDescription, openSigningContext, sendSelfPayment } from './submit.js';
import { row, type Style } from './ui.js';

export interface RevokeOptions {
  /** Round number, or "now" for the current round. */
  after: string | undefined;
  yes?: boolean;
  log: (line: string) => void;
  style: Style;
}

/**
 * Publish a revocation (README: Protocol > Revocation): from then on,
 * verifiers report attestations by this address confirmed after the given
 * round as revoked. It is public and cannot be undone.
 */
export async function revokeCommand(cfg: Config, opts: RevokeOptions): Promise<number> {
  const { log, style: s } = opts;
  if (opts.after === undefined) {
    throw new CliError('say from when: --after <round>, or --after now. Run "stele help revoke".');
  }
  const after = opts.after.trim().toLowerCase();
  if (after !== 'now' && !/^\d+$/.test(after)) throw new CliError(`--after must be a round number or "now", not "${opts.after}"`);

  let revokeAfter = after === 'now' ? -1 : Number(after);
  if (!Number.isSafeInteger(revokeAfter) && after !== 'now') throw new CliError('--after is too large');

  const ctx = await openSigningContext(cfg, {
    log,
    style: s,
    yes: opts.yes,
    beforeUnlock: async ({ sender, lastRound }) => {
      if (revokeAfter === -1) revokeAfter = lastRound;
      log(s.bold(s.yellow('Revoke signatures')));
      log('');
      log(row(s, 'account', sender));
      log(row(s, 'after round', `${revokeAfter} ${s.dim(`(the chain is at round ${lastRound})`)}`));
      log('');
      log('  This publishes, permanently and publicly, that signatures by this account');
      log(`  confirmed after round ${revokeAfter} must be treated as revoked.`);
      log('  Verifiers will flag them. Earlier signatures are not affected. It cannot be undone.');
      if (revokeAfter < lastRound) {
        log(s.yellow(`  Signatures already made after round ${revokeAfter} will be flagged too.`));
      }
      log('');
      if (!opts.yes && !(await confirmTyped(`  Type ${s.bold('revoke')} to continue: `, 'revoke'))) {
        throw new CliError('cancelled; nothing was published');
      }
    },
  });

  log('');
  log(row(s, 'signer', ctx.sender));
  log(row(s, 'key', keyDescription(ctx, s)));
  const { txid, round } = await sendSelfPayment(ctx, encodeRevocationNote(revokeAfter), log, s);
  log('');
  log(`${s.ok ? s.ok + ' ' : ''}${s.bold('Revocation published')} ${s.dim(`in round ${round} (txid ${txid}).`)}`);
  log(s.dim(`  Signatures by ${ctx.sender} after round ${revokeAfter} now verify as REVOKED.`));
  return 0;
}
