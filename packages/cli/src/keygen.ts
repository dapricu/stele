import { CliError } from './chain.js';
import type { Config } from './config.js';
import { createKeyFile, inspectKeyFile, keyFileExists } from './keystore.js';
import { newPassphrase } from './prompt.js';
import { NETWORK_LABEL } from './chain.js';
import { TESTNET_DISPENSER } from './submit.js';
import { clean, row, type Style } from './ui.js';

/** Create a new encrypted Falcon-1024 key. Never overwrites an existing one. */
export async function keygenCommand(cfg: Config, opts: { log: (line: string) => void; style: Style }): Promise<number> {
  const { log, style: s } = opts;
  if (keyFileExists(cfg.keyFile)) {
    const { address } = inspectKeyFile(cfg.keyFile);
    throw new CliError(
      `${cfg.keyFile} already exists (address ${address}). Stele never overwrites a key; ` +
        'use --key <path> to create another one.',
    );
  }
  log(s.bold(`New Falcon-1024 key for ${NETWORK_LABEL[cfg.network]}`));
  log(s.dim(`Choose a passphrase. It encrypts ${cfg.keyFile} and cannot be recovered if lost.`));
  const address = createKeyFile(cfg.keyFile, await newPassphrase(), cfg.network);
  log('');
  log(`${s.ok ? s.ok + ' ' : ''}Key created and encrypted.`);
  log(row(s, 'key file', `${clean(cfg.keyFile)} ${s.dim('(keep it private and backed up)')}`));
  log(row(s, 'address', s.bold(address)));
  log('');
  log(s.bold('Next, either'));
  log(
    cfg.network === 'testnet'
      ? `  • fund this address with Testnet ALGO (${s.cyan(TESTNET_DISPENSER)}) and sign with it, or`
      : '  • fund this address with ALGO and sign with it, or',
  );
  log('  • rekey an existing account to this address with your wallet, and sign with --account <that account>.');
  log(s.dim('  Each signature costs about 0.003 ALGO; an account keeps a 0.1 ALGO minimum balance.'));
  if (cfg.network === 'testnet') log(s.dim('  This key is for Testnet: add --network testnet to each command that signs.'));
  log(s.dim('  Then declare who you are with: stele link orcid:<your ORCID iD>  (see stele help link).'));
  return 0;
}
