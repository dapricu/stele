import algosdk from 'algosdk';
import {
  ChainReader,
  UnavailableError,
  checkIdentities,
  encodeIdentityNote,
  explorerAccountUrl,
  findRevocations,
  identityInstructions,
  identityLabel,
  parseIdentity,
  type IdentityRef,
} from '@stele/core';
import { CliError, NETWORK_LABEL, nodeIdentityEnv } from './chain.js';
import { chainSources, type Config } from './config.js';
import { inspectKeyFile, keyFileExists } from './keystore.js';
import { confirmTyped } from './prompt.js';
import { keyDescription, openSigningContext, sendSelfPayment } from './submit.js';
import { clean, row, type Style } from './ui.js';
import { printIdentities } from './verify.js';

/**
 * Identity declarations (README: Protocol > Identity). A link is only shown
 * as confirmed when BOTH directions hold:
 *   1. the address declares the identity on-chain (Falcon-signed `link` note);
 *   2. the identity lists the address (ORCID record, DNS TXT or .well-known).
 * Either half alone proves nothing: anyone can list any address on their own
 * ORCID record, and anyone can claim any ORCID iD on-chain.
 */
export interface IdentityOptions {
  yes?: boolean;
  log: (line: string) => void;
  style: Style;
}

function parseOrFail(text: string): IdentityRef {
  try {
    return parseIdentity(text);
  } catch (e) {
    throw new CliError((e as Error).message);
  }
}

export async function linkCommand(identity: string, cfg: Config, opts: IdentityOptions): Promise<number> {
  return publish('link', parseOrFail(identity), cfg, opts);
}

export async function unlinkCommand(identity: string, cfg: Config, opts: IdentityOptions): Promise<number> {
  return publish('unlink', parseOrFail(identity), cfg, opts);
}

async function publish(action: 'link' | 'unlink', ref: IdentityRef, cfg: Config, opts: IdentityOptions): Promise<number> {
  const { log, style: s } = opts;
  const note = encodeIdentityNote(action, ref.id);
  const ctx = await openSigningContext(cfg, {
    log,
    style: s,
    yes: opts.yes,
    beforeUnlock: async ({ sender }) => {
      log(s.bold(action === 'link' ? 'Declare an identity' : 'Withdraw an identity'));
      log('');
      log(row(s, 'account', sender));
      log(row(s, 'identity', identityLabel(ref)));
      log('');
      log(
        action === 'link'
          ? '  This publishes, permanently and publicly, that this account belongs to that identity.'
          : '  This publishes, permanently and publicly, that this account no longer claims that identity.',
      );
      if (action === 'link') log('  It is only confirmed once the identity also lists the account (instructions follow).');
      log('');
      if (!opts.yes && !(await confirmTyped(`  Type ${s.bold(action)} to continue: `, action))) {
        throw new CliError('cancelled; nothing was published');
      }
    },
  });
  log('');
  log(row(s, 'signer', ctx.sender));
  log(row(s, 'key', keyDescription(ctx, s)));
  const { txid, round } = await sendSelfPayment(ctx, note, log, s);
  log('');
  log(`${s.ok ? s.ok + ' ' : ''}${s.bold(action === 'link' ? 'Identity declared' : 'Identity withdrawn')} ${s.dim(`in round ${round} (txid ${txid}).`)}`);
  if (action === 'link') {
    log('');
    log(s.bold('Now complete the other half, so verifiers can confirm the link:'));
    for (const line of identityInstructions(ref, ctx.sender, explorerAccountUrl(ctx.network, ctx.sender))) log(`  ${line}`);
    log('');
    log(s.dim(`  Check it any time with: stele identity${cfg.network === 'mainnet' ? ' --network mainnet' : ''}`));
  } else {
    log(s.dim('  You can now also remove the address from that identity’s record.'));
  }
  return 0;
}

/** Show the identities an address declares, and whether each is confirmed. Read-only. */
export async function identityCommand(address: string | undefined, cfg: Config, opts: IdentityOptions): Promise<number> {
  const { log, style: s } = opts;
  let who = address?.trim();
  if (!who) {
    if (!keyFileExists(cfg.keyFile)) {
      throw new CliError(`give an address, or create a key first (no key file at ${cfg.keyFile})`);
    }
    who = cfg.account ?? inspectKeyFile(cfg.keyFile).address;
  }
  if (!algosdk.isValidAddress(who)) throw new CliError(`${who} is not a valid Algorand address`);
  const reader = new ChainReader(chainSources(cfg));
  try {
    const revocations = await findRevocations(reader, who);
    const identities = await checkIdentities(reader, who, revocations, nodeIdentityEnv);
    log(`${s.bold('Identities of')} ${who} ${s.dim(`(${NETWORK_LABEL[cfg.network]})`)}`);
    log('');
    printIdentities({ identities, identityCheck: 'checked' }, log, s);
    if (revocations.length > 0) {
      const r = Math.min(...revocations.map((x) => x.revokeAfter));
      log(row(s, 'revoked', s.red(`this address revoked its signatures after round ${r}; later declarations are ignored`)));
    }
    if (identities.some((i) => i.confirmation.status !== 'confirmed')) {
      log('');
      log(s.dim('  An identity is confirmed only when it also lists this address. To complete one:'));
      for (const i of identities.filter((x) => x.confirmation.status !== 'confirmed')) {
        log(s.dim(`  ${clean(identityLabel(i.ref))}:`));
        for (const line of identityInstructions(i.ref, who, explorerAccountUrl(cfg.network, who))) log(s.dim(`    ${line}`));
      }
    }
    return 0;
  } catch (e) {
    if (e instanceof UnavailableError) throw new CliError(`could not look up identities: ${e.message}`);
    throw e;
  }
}
