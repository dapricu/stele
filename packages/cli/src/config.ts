import { DEFAULT_ENDPOINTS, type ChainSources, type NetworkName } from '@stele/core';
import { CliError } from './chain.js';

/**
 * Configuration. Precedence: command-line flag > environment variable > default.
 *
 *   --network <name>     STELE_NETWORK       testnet (default) or mainnet. `verify` follows the
 *                                             receipt's network unless one is given.
 *   --algod <url>        STELE_ALGOD_URL     comma-separated; the flag may repeat. sign uses the
 *                                             first; verify reads the block from all and
 *                                             requires them to agree. Default: AlgoNode.
 *   --algod-token <t>    STELE_ALGOD_TOKEN   sent to the first algod node only
 *   --indexer <url>      STELE_INDEXER_URL   comma-separated; the flag may repeat
 *   --key <path>         STELE_KEY_FILE      default: ./.stele/<network>-key.json
 *   --account <address>  STELE_ACCOUNT       sign as an account rekeyed to the Falcon key
 *   --max-fee <ALGO>     STELE_MAX_FEE       default 0.003
 */
export interface Config {
  network: NetworkName;
  /** True if the network was chosen explicitly (flag or environment). */
  networkExplicit: boolean;
  algodUrls: string[];
  algodExplicit: boolean;
  algodToken: string;
  indexerUrls: string[];
  indexerExplicit: boolean;
  keyFile: string;
  keyExplicit: boolean;
  /** Account to sign as, if not the Falcon key's own address (rekeyed account). */
  account?: string;
  /** Highest fee to pay per transaction, in microALGO. */
  maxFee: bigint;
}

export interface ConfigFlags {
  network?: string;
  algod?: string[];
  'algod-token'?: string;
  indexer?: string[];
  key?: string;
  account?: string;
  'max-fee'?: string;
}

export function defaultKeyFile(network: NetworkName): string {
  return `.stele/${network}-key.json`;
}

export function parseNetwork(text: string): NetworkName {
  const n = text.trim().toLowerCase();
  if (n !== 'testnet' && n !== 'mainnet') throw new CliError(`--network must be "testnet" or "mainnet", not ${JSON.stringify(text)}`);
  return n;
}

export function resolveConfig(flags: ConfigFlags, env: NodeJS.ProcessEnv = process.env): Config {
  const fromEnvList = (v?: string) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);
  const netText = flags.network ?? env.STELE_NETWORK;
  const network = netText === undefined ? 'testnet' : parseNetwork(netText);
  const algod = flags.algod?.length ? flags.algod : fromEnvList(env.STELE_ALGOD_URL);
  const indexer = flags.indexer?.length ? flags.indexer : fromEnvList(env.STELE_INDEXER_URL);
  const key = flags.key ?? env.STELE_KEY_FILE;
  return {
    network,
    networkExplicit: netText !== undefined,
    algodUrls: (algod ?? DEFAULT_ENDPOINTS[network].algod).map(stripSlash),
    algodExplicit: algod !== undefined,
    algodToken: flags['algod-token'] ?? env.STELE_ALGOD_TOKEN ?? '',
    indexerUrls: (indexer ?? DEFAULT_ENDPOINTS[network].indexer).map(stripSlash),
    indexerExplicit: indexer !== undefined,
    keyFile: key ?? defaultKeyFile(network),
    keyExplicit: key !== undefined,
    ...((flags.account ?? env.STELE_ACCOUNT) ? { account: (flags.account ?? env.STELE_ACCOUNT)!.trim() } : {}),
    maxFee: parseMaxFee(flags['max-fee'] ?? env.STELE_MAX_FEE),
  };
}

/**
 * The same configuration for another network: default endpoints and key file
 * follow the network; anything given explicitly is kept. Used by `verify`,
 * which follows the network named in the receipt.
 */
export function forNetwork(cfg: Config, network: NetworkName): Config {
  if (network === cfg.network) return cfg;
  if (cfg.networkExplicit) {
    throw new CliError(`the receipt is for ${network}, but --network ${cfg.network} was given`);
  }
  return {
    ...cfg,
    network,
    algodUrls: cfg.algodExplicit ? cfg.algodUrls : DEFAULT_ENDPOINTS[network].algod,
    indexerUrls: cfg.indexerExplicit ? cfg.indexerUrls : DEFAULT_ENDPOINTS[network].indexer,
    keyFile: cfg.keyExplicit ? cfg.keyFile : defaultKeyFile(network),
  };
}

export function chainSources(cfg: Config): ChainSources {
  return { network: cfg.network, algodUrls: cfg.algodUrls, algodToken: cfg.algodToken, indexerUrls: cfg.indexerUrls };
}

/** Default 0.003 ALGO (a normal Falcon-signed transaction); see checkFee in submit.ts. */
function parseMaxFee(text: string | undefined): bigint {
  if (text === undefined) return 3_000n;
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (!m) throw new CliError(`--max-fee must be an ALGO amount like 0.005, not ${JSON.stringify(text)}`);
  const micro = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0'));
  if (micro < 1_000n) throw new CliError('--max-fee is below the network minimum fee (0.001 ALGO)');
  return micro;
}

function stripSlash(u: string): string {
  return u.replace(/\/+$/, '');
}
