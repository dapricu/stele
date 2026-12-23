import algosdk from 'algosdk';
import { promises as dns } from 'node:dns';
import { NETWORKS, type IdentityCheckEnv, type NetworkName } from '@stele/core';

export class CliError extends Error {
  constructor(message: string, readonly exitCode = 2) {
    super(message);
  }
}

export const NETWORK_LABEL: Record<NetworkName, string> = { testnet: 'Algorand Testnet', mainnet: 'Algorand Mainnet' };

export function makeAlgod(url: string, token: string): algosdk.Algodv2 {
  // No port argument: an empty one would erase the port in the URL (http://localhost:8080).
  return new algosdk.Algodv2(token, url);
}

/** Refuse to continue unless the algod node is on `network`. */
export async function ensureNetwork(algod: algosdk.Algodv2, url: string, network: NetworkName): Promise<void> {
  let params;
  try {
    params = await algod.getTransactionParams().do();
  } catch (e) {
    throw new CliError(`cannot reach algod at ${url}: ${(e as Error).message}`);
  }
  assertNetworkParams(params, url, network);
}

/**
 * Check that transaction parameters belong to `network`. Called on the exact
 * parameters a transaction is built from, right before signing, so a node
 * cannot pass one check and then hand out another network's parameters.
 */
export function assertNetworkParams(
  params: { genesisID?: string; genesisHash?: Uint8Array },
  url: string,
  network: NetworkName,
): void {
  const want = NETWORKS[network];
  const hash = params.genesisHash ? Buffer.from(params.genesisHash).toString('base64') : '';
  if (params.genesisID !== want.genesisId || hash !== want.genesisHash) {
    throw new CliError(
      `algod at ${url} gave parameters for ${JSON.stringify(params.genesisID ?? 'an unknown network')}, ` +
        `not ${NETWORK_LABEL[network]}; nothing was signed.`,
    );
  }
}

/** Identity checks from Node.js: system DNS for TXT records, global fetch for ORCID and websites. */
export const nodeIdentityEnv: IdentityCheckEnv = {
  resolveTxt: (name) => dns.resolveTxt(name),
};
