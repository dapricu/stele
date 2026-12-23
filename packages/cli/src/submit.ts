import algosdk from 'algosdk';
import { checkSigningAuthority } from './authority.js';
import { NETWORKS, type NetworkName } from '@stele/core';
import { CliError, NETWORK_LABEL, assertNetworkParams, ensureNetwork, makeAlgod } from './chain.js';
import { defaultKeyFile, type Config } from './config.js';
import { inspectKeyFile, keyFileExists, loadAccount, type FalconAccount } from './keystore.js';
import { confirmTyped, passphraseToUnlock } from './prompt.js';
import { clean, row, type Style } from './ui.js';

export const TESTNET_DISPENSER = 'https://lora.algokit.io/testnet/fund';

export function fundingHint(network: NetworkName): string {
  return network === 'testnet' ? `Fund it at ${TESTNET_DISPENSER}` : 'Send ALGO to it from a wallet or an exchange';
}

/**
 * Everything needed to publish a Falcon-signed 0-ALGO self-payment: the
 * unlocked key, the account it signs for, and an algod client checked to be
 * on the right network. Shared by `sign` and `revoke`, so both apply the same rules:
 * only a Falcon-1024 key may authorise, checked on-chain.
 */
export interface SigningContext {
  network: NetworkName;
  algod: algosdk.Algodv2;
  algodUrl: string;
  /** Highest fee this run may pay, in microALGO (--max-fee). */
  maxFee: bigint;
  sender: string;
  key: FalconAccount;
  mode: 'native' | 'rekeyed';
}

export interface OpenOptions {
  log: (line: string) => void;
  style: Style;
  /**
   * Called after the network and authority checks, before the passphrase is
   * asked for. Use it to show what will happen and ask for confirmation.
   */
  beforeUnlock?: (info: { sender: string; algod: algosdk.Algodv2; lastRound: number }) => Promise<void>;
  /** Skip interactive confirmations (--yes). */
  yes?: boolean;
}

/** The account that would sign with this configuration, if there is a key file. Not checked on-chain. */
export function signingAddress(cfg: Config): string | undefined {
  return cfg.account ?? (keyFileExists(cfg.keyFile) ? inspectKeyFile(cfg.keyFile).address : undefined);
}

export async function openSigningContext(cfg: Config, opts: OpenOptions): Promise<SigningContext> {
  const { log, style: s } = opts;
  if (cfg.account !== undefined && !algosdk.isValidAddress(cfg.account)) {
    throw new CliError(`--account ${cfg.account} is not a valid Algorand address`);
  }
  if (!keyFileExists(cfg.keyFile)) {
    const other = cfg.network === 'mainnet' ? 'testnet' : 'mainnet';
    const hint = !cfg.keyExplicit && keyFileExists(defaultKeyFile(other)) ? ` There is a ${NETWORK_LABEL[other]} key here: to use it, add --network ${other}.` : '';
    throw new CliError(`no key file at ${cfg.keyFile}. Create one with: stele keygen${cfg.network === 'testnet' ? ' --network testnet' : ''}.${hint}`, 3);
  }
  const { address: falconAddress, version, network: keyNetwork } = inspectKeyFile(cfg.keyFile);
  if (keyNetwork !== cfg.network) {
    throw new CliError(`${cfg.keyFile} is a ${keyNetwork} key, but this command is for ${cfg.network}. To use it, add --network ${keyNetwork}.`);
  }
  if (!algosdk.isValidAddress(falconAddress)) throw new CliError(`${cfg.keyFile} does not hold a valid address`);
  const sender = cfg.account ?? falconAddress;

  const algodUrl = cfg.algodUrls[0]!;
  const algod = makeAlgod(algodUrl, cfg.algodToken);
  await ensureNetwork(algod, algodUrl, cfg.network);

  // Only a Falcon-1024 key may authorise: the account is either the key's own
  // address, or an account rekeyed to it. Checked on-chain, before unlocking.
  const info = await algod.accountInformation(sender).do();
  const mode = checkSigningAuthority(sender, falconAddress, info.authAddr?.toString());

  if (opts.beforeUnlock) {
    const status = await algod.status().do();
    await opts.beforeUnlock({ sender, algod, lastRound: Number(status.lastRound) });
  }
  if (cfg.network === 'mainnet' && !opts.yes) {
    log('');
    log(s.yellow(`  This publishes a permanent, public transaction on ${NETWORK_LABEL.mainnet} and pays its fee in real ALGO.`));
    if (!(await confirmTyped(`  Type ${s.bold('mainnet')} to continue: `, 'mainnet'))) {
      throw new CliError('cancelled; nothing was signed');
    }
  }

  if (version !== 2) {
    throw new CliError(
      `${cfg.keyFile} is an unencrypted key file from a pre-release build. Stele no longer reads those ` +
        'automatically (a key file planted in a folder could otherwise be adopted). Create a new key with stele keygen.',
    );
  }
  // Say which key is about to be unlocked, so a key file planted in this
  // folder cannot be used without you seeing its address first.
  log(row(s, 'key file', `${clean(cfg.keyFile)} ${s.dim(`(Falcon address ${falconAddress})`)}`));
  const key = loadAccount(cfg.keyFile, await passphraseToUnlock());
  if (key.address !== falconAddress) throw new CliError(`${cfg.keyFile}: key does not match its stored address`);
  return { network: cfg.network, algod, algodUrl, maxFee: cfg.maxFee, sender, key, mode };
}

export interface SendHooks {
  /** Runs after signing and before submitting. The txid is final; after `lastValid` it can no longer be confirmed. */
  beforeSubmit?: (txid: string, lastValid: number) => void;
  /** Runs only if algod clearly refuses the transaction (nothing was published). */
  onRejected?: () => void;
  /** Shown when the outcome is unknown; e.g. "pending receipts kept at …". */
  notConfirmedHint?: (txid: string) => string;
}

/** Build, fee, sign, submit and confirm a 0-ALGO self-payment carrying `note`. */
export async function sendSelfPayment(
  ctx: SigningContext,
  note: Uint8Array,
  log: (line: string) => void,
  s: Style,
  hooks: SendHooks = {},
): Promise<{ txid: string; round: number; fee: bigint }> {
  const { algod, sender, key } = ctx;
  const signer = algosdk.addressWithSignersFromRawFalcon1024Signer(
    { falcon1024PublicKey: key.publicKey, falcon1024Signer: key.sign },
    algosdk.Address.fromString(sender),
  );
  const sp = await algod.getTransactionParams().do();
  // Check the exact parameters the transaction is built from.
  assertNetworkParams(sp, ctx.algodUrl, ctx.network);
  const build = (fee: bigint) =>
    algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender,
      receiver: sender,
      amount: 0,
      note,
      suggestedParams: { ...sp, flatFee: true, fee },
    });
  const fee = await requiredFee(algod, build(sp.minFee), signer.emptyTxnSigner, sp);
  checkFee(fee, ctx.maxFee);

  const info = await algod.accountInformation(sender).do();
  if (info.amount < info.minBalance + fee) {
    throw new CliError(
      `account ${sender} has ${fmtAlgo(info.amount)} ALGO; it needs at least ` +
        `${fmtAlgo(info.minBalance + fee)} (minimum balance + fee). ${fundingHint(ctx.network)}`,
      3,
    );
  }

  const txn = build(fee);
  const want = NETWORKS[ctx.network];
  if (txn.genesisID !== want.genesisId || algosdk.bytesToBase64(txn.genesisHash!) !== want.genesisHash) {
    throw new CliError(`internal check failed: the transaction is not for ${NETWORK_LABEL[ctx.network]}; nothing was signed`);
  }
  const txid = txn.txID();
  const [signed] = await signer.txnSigner([txn], [0]);
  hooks.beforeSubmit?.(txid, Number(txn.lastValid));

  log(row(s, 'fee', `${fmtAlgo(fee)} ALGO`));
  try {
    await algod.sendRawTransaction(signed!).do();
  } catch (e) {
    // Only a clear refusal means that nothing was published. If the connection
    // broke, or a server in between failed, the transaction may be on its way:
    // deleting the drafts would lose the only copy of its salt.
    const status = (e as { response?: { status?: number } }).response?.status;
    if (status !== undefined && status >= 400 && status < 500 && status !== 408) {
      hooks.onRejected?.();
      throw new CliError(`algod rejected the transaction: ${(e as Error).message}`);
    }
    const hint = hooks.notConfirmedHint?.(txid);
    throw new CliError(`the connection failed while sending (${(e as Error).message}), so transaction ${txid} may have been accepted.${hint ? ' ' + hint : ''}`);
  }
  log(row(s, 'txid', `${txid} ${s.dim('· waiting for confirmation…')}`));

  let confirmed;
  try {
    confirmed = await algosdk.waitForConfirmation(algod, txid, 10);
  } catch (e) {
    const hint = hooks.notConfirmedHint?.(txid);
    throw new CliError(`not confirmed yet (${(e as Error).message}).${hint ? ' ' + hint : ''}`);
  }
  const round = Number(confirmed.confirmedRound);
  log(row(s, 'confirmed', `round ${round}`));
  return { txid, round, fee };
}

export function keyDescription(ctx: SigningContext, s: Style): string {
  return ctx.mode === 'native'
    ? `Falcon-1024 ${s.dim('(native account)')}`
    : `Falcon-1024 ${ctx.key.address} ${s.dim('(rekeyed account)')}`;
}

/**
 * Fee a Falcon-signed transaction needs. Falcon signatures carry a fee
 * surcharge, so ask algod via simulate (with an empty placeholder signature)
 * instead of hard-coding it.
 */
async function requiredFee(
  algod: algosdk.Algodv2,
  txn: algosdk.Transaction,
  emptySigner: algosdk.TransactionSigner,
  sp: algosdk.SuggestedParams,
): Promise<bigint> {
  const [placeholder] = await emptySigner([txn], [0]);
  const stxn = algosdk.decodeMsgpack(placeholder!, algosdk.SignedTransaction);
  const sim = await algod
    .simulateTransactions(
      new algosdk.modelsv2.SimulateRequest({
        txnGroups: [new algosdk.modelsv2.SimulateRequestTransactionGroup({ txns: [stxn] })],
        allowEmptySignatures: true,
      }),
    )
    .do();
  const group = sim.txnGroups[0];
  const minFee = BigInt(sp.minFee);
  let fee = minFee;
  if (group?.groupUsage !== undefined) {
    // groupUsage is in millionths of a basic fee unit (minFee).
    const usage = BigInt(group.groupUsage);
    fee = (usage * minFee + 999_999n) / 1_000_000n;
  }
  // Under congestion algod asks for a per-byte fee; a Falcon-signed txn is ~3.2 KB.
  const perByte = BigInt(sp.fee ?? 0);
  if (perByte > 0n) {
    const approxSize = BigInt(placeholder!.length + 1_300);
    if (perByte * approxSize > fee) fee = perByte * approxSize;
  }
  return fee < minFee ? minFee : fee;
}

/** Default fee cap: exactly the normal fee of a Falcon-signed transaction. */
export const DEFAULT_MAX_FEE = 3_000n; // microALGO = 0.003 ALGO

/**
 * Refuse fees above the cap. The fee comes from what algod reports, so a
 * malicious or broken node could otherwise make you pay up to your balance.
 */
export function checkFee(fee: bigint, maxFee: bigint): void {
  if (fee > maxFee) {
    throw new CliError(
      `the node asks for a fee of ${fmtAlgo(fee)} ALGO, above your limit of ${fmtAlgo(maxFee)} ALGO ` +
        '(a normal Falcon-signed transaction costs 0.003). Nothing was signed. If the network is congested ' +
        'and you accept the fee, raise the limit with --max-fee <ALGO>.',
    );
  }
}

export function fmtAlgo(micro: bigint | number): string {
  const m = BigInt(micro);
  return `${m / 1_000_000n}.${(m % 1_000_000n).toString().padStart(6, '0')}`;
}
