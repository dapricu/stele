import { CliError } from './chain.js';

/**
 * Decide whether the local Falcon key may sign for `account`, given the
 * account's current on-chain auth address (undefined = not rekeyed).
 *
 * Stele only ever signs with a Falcon-1024 key, so exactly two cases pass:
 * - native:  account is the Falcon key's own address and is not rekeyed away;
 * - rekeyed: account (e.g. an old Ed25519 address) is rekeyed to the Falcon key.
 * Everything else is refused with an explanation. Stele never signs with,
 * or for, a key that is not post-quantum.
 */
export function checkSigningAuthority(
  account: string,
  falconAddress: string,
  onChainAuthAddr: string | undefined,
): 'native' | 'rekeyed' {
  const authorizer = onChainAuthAddr ?? account;
  if (authorizer === falconAddress) return account === falconAddress ? 'native' : 'rekeyed';

  if (account === falconAddress) {
    throw new CliError(
      `your Falcon account ${account} has been rekeyed to ${onChainAuthAddr}; this key can no longer sign for it`,
    );
  }
  if (onChainAuthAddr === undefined) {
    throw new CliError(
      `account ${account} is controlled by its own key, not by your Falcon key ${falconAddress}. ` +
        `If it is an ordinary (Ed25519) account, rekey it to ${falconAddress} with your wallet first; ` +
        `Stele only signs with Falcon-1024.`,
    );
  }
  throw new CliError(
    `account ${account} is authorised by ${onChainAuthAddr}, not by your Falcon key ${falconAddress}`,
  );
}
