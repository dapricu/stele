import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { CliError } from './chain.js';
import { checkNewPassphrase } from './keystore.js';

/**
 * Passphrase input. Interactive terminals get a hidden prompt (nothing is
 * echoed). For scripts, STELE_PASSPHRASE is read instead; that is less safe
 * (environment variables can leak into logs and process listings), so prefer
 * the prompt.
 */
export const PASSPHRASE_ENV = 'STELE_PASSPHRASE';

async function askHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new CliError(`a passphrase is needed: run in a terminal, or set ${PASSPHRASE_ENV} for scripted use`);
  }
  process.stderr.write(question);
  const muted = new Writable({ write: (_chunk, _enc, cb) => cb() });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  try {
    return await rl.question('');
  } finally {
    rl.close();
    process.stderr.write('\n');
  }
}

/** Passphrase to unlock an existing key file. */
export async function passphraseToUnlock(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return env[PASSPHRASE_ENV] ?? askHidden('Passphrase for the Stele key: ');
}

/** New passphrase (asked twice when interactive). */
export async function newPassphrase(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const fromEnv = env[PASSPHRASE_ENV];
  if (fromEnv !== undefined) {
    checkNewPassphrase(fromEnv);
    return fromEnv;
  }
  const first = await askHidden('New passphrase to encrypt the key (12+ characters): ');
  checkNewPassphrase(first);
  const second = await askHidden('Repeat the passphrase: ');
  if (first !== second) throw new CliError('passphrases do not match');
  return first;
}

/**
 * Ask the user to type `expected` to go ahead (visible input). Refuses
 * without a terminal: irreversible actions need a person or an explicit --yes.
 */
export async function confirmTyped(question: string, expected: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    throw new CliError('confirmation needed: run in a terminal, or pass --yes if you are sure');
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  try {
    return (await rl.question(question)).trim() === expected;
  } finally {
    rl.close();
  }
}
