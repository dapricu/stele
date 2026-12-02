import { falcon1024 } from '@algorandfoundation/falcon-wasm';
import algosdk from 'algosdk';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CliError } from './chain.js';

/**
 * Local Falcon-1024 account key, encrypted with a passphrase.
 *
 * The secret is a standard 25-word Algorand mnemonic. The Falcon key pair is
 * derived from it exactly as algosdk specifies:
 *   seed = pq25WordMnemonicToSeed(mnemonic, "f1")
 *   (pk, sk) = falcon1024.generateKey(seed)      // deterministic
 * so the same words recover the same Falcon account in any compatible wallet.
 *
 * At rest the mnemonic is encrypted (file format v2):
 *   key        = scrypt(passphrase, salt, N=2^17, r=8, p=1) -> 32 bytes
 *   ciphertext = AES-256-GCM(key, iv, mnemonic), with the file header
 *                (version, network, scheme, address, KDF and cipher params) as
 *                associated data, so editing any of them is detected.
 * Only symmetric primitives with 256-bit keys are used; Grover's algorithm
 * leaves them ~128-bit security against quantum computers, which matches the
 * post-quantum goal. scrypt makes each passphrase guess cost ~128 MiB of RAM.
 *
 * The secret never leaves this module: nothing here logs it, and callers get
 * only the public key, the address and a signing function.
 */
export interface FalconAccount {
  address: string;
  publicKey: Uint8Array;
  sign: (bytes: Uint8Array) => Promise<Uint8Array>;
}

export const MIN_PASSPHRASE_LENGTH = 12;

const SCRYPT = { N: 2 ** 17, r: 8, p: 1 } as const;
/** Bounds for parameters read from a file: at least our defaults, at most ~1 GiB / a few seconds. */
const SCRYPT_LIMITS = { N: [2 ** 17, 2 ** 20], r: [8, 16], p: [1, 4] } as const;
const SCRYPT_MAXMEM = 1100 * 1024 * 1024;

interface KeyHeader {
  'stele-key': 2;
  network: 'testnet' | 'mainnet';
  scheme: 'falcon1024';
  address: string;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
  cipher: { name: 'aes-256-gcm'; iv: string };
}
interface KeyFileV2 extends KeyHeader {
  ciphertext: string;
  tag: string;
}

export type KeyFileInfo = { version: number; address: string; network: 'testnet' | 'mainnet' };

function derive(mnemonic: string): { address: string; publicKey: Uint8Array; privateKey: Uint8Array } {
  const seed = algosdk.pq25WordMnemonicToSeed(mnemonic, algosdk.FALCON_1024_SCHEME);
  const { publicKey, privateKey } = falcon1024.generateKey(seed);
  const { address } = algosdk.addressFromPQKey(algosdk.FALCON_1024_SCHEME, publicKey);
  return { address: address.toString(), publicKey, privateKey };
}

export function checkNewPassphrase(passphrase: string): void {
  if ([...passphrase].length < MIN_PASSPHRASE_LENGTH) {
    throw new CliError(`passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`);
  }
}

/** Associated data: the header serialised with a fixed key order. */
function aad(h: KeyHeader): Buffer {
  return Buffer.from(
    JSON.stringify([h['stele-key'], h.network, h.scheme, h.address, h.kdf.name, h.kdf.N, h.kdf.r, h.kdf.p, h.kdf.salt, h.cipher.name, h.cipher.iv]),
    'utf8',
  );
}

function kdf(passphrase: string, k: KeyHeader['kdf']): Buffer {
  return scryptSync(passphrase.normalize('NFC'), Buffer.from(k.salt, 'hex'), 32, {
    N: k.N,
    r: k.r,
    p: k.p,
    maxmem: SCRYPT_MAXMEM,
  });
}

function encrypt(mnemonic: string, address: string, passphrase: string, network: 'testnet' | 'mainnet'): KeyFileV2 {
  checkNewPassphrase(passphrase);
  const header: KeyHeader = {
    'stele-key': 2,
    network,
    scheme: 'falcon1024',
    address,
    kdf: { name: 'scrypt', ...SCRYPT, salt: randomBytes(32).toString('hex') },
    cipher: { name: 'aes-256-gcm', iv: randomBytes(12).toString('hex') },
  };
  const c = createCipheriv('aes-256-gcm', kdf(passphrase, header.kdf), Buffer.from(header.cipher.iv, 'hex'));
  c.setAAD(aad(header));
  const ct = Buffer.concat([c.update(mnemonic, 'utf8'), c.final()]);
  return { ...header, ciphertext: ct.toString('hex'), tag: c.getAuthTag().toString('hex') };
}

function decrypt(file: KeyFileV2, passphrase: string): string {
  if (file.kdf?.name !== 'scrypt' || file.cipher?.name !== 'aes-256-gcm') {
    throw new CliError('key file uses an unsupported encryption scheme');
  }
  // Refuse weakened (or absurdly expensive) parameters a tampered file could carry.
  const inRange = (v: unknown, [lo, hi]: readonly [number, number]) => Number.isSafeInteger(v) && (v as number) >= lo && (v as number) <= hi;
  if (!inRange(file.kdf.N, SCRYPT_LIMITS.N) || !inRange(file.kdf.r, SCRYPT_LIMITS.r) || !inRange(file.kdf.p, SCRYPT_LIMITS.p)) {
    throw new CliError('key file KDF parameters are outside the allowed range (file damaged or tampered with)');
  }
  const hex = (v: unknown, bytes?: number) =>
    typeof v === 'string' && /^([0-9a-f]{2})+$/.test(v) && (bytes === undefined || v.length === bytes * 2);
  if (!hex(file.kdf.salt, 32) || !hex(file.cipher.iv, 12) || !hex(file.tag, 16) || !hex(file.ciphertext)) {
    throw new CliError('key file is malformed (file damaged or tampered with)');
  }
  try {
    const d = createDecipheriv('aes-256-gcm', kdf(passphrase, file.kdf), Buffer.from(file.cipher.iv, 'hex'));
    d.setAAD(aad(file));
    d.setAuthTag(Buffer.from(file.tag, 'hex'));
    return Buffer.concat([d.update(Buffer.from(file.ciphertext, 'hex')), d.final()]).toString('utf8');
  } catch {
    throw new CliError('wrong passphrase, or the key file was modified');
  }
}

function writeNew(path: string, body: object): void {
  mkdirSync(dirname(path), { recursive: true });
  // 'wx': never overwrite; 0o600: owner-only on POSIX.
  writeFileSync(path, JSON.stringify(body, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
}

/** Create a new encrypted key file. Never overwrites an existing file. Returns the address. */
export function createKeyFile(path: string, passphrase: string, network: 'testnet' | 'mainnet' = 'testnet'): string {
  if (existsSync(path)) throw new CliError(`refusing to overwrite existing key file ${path}`);
  checkNewPassphrase(passphrase);
  // A fresh 25-word mnemonic (from a random seed) used only as the PQ seed source.
  const mnemonic = algosdk.secretKeyToMnemonic(algosdk.generateAccount().sk);
  const { address } = derive(mnemonic);
  writeNew(path, encrypt(mnemonic, address, passphrase, network));
  return address;
}

export function keyFileExists(path: string): boolean {
  return existsSync(path);
}

function readKeyFile(path: string): KeyFileV2 | { 'stele-key': number; address: string; network: 'testnet' | 'mainnet' } {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    // Only the error code: never echo any of the file's contents.
    throw new CliError(`cannot read key file ${path} (${(e as NodeJS.ErrnoException).code ?? 'read error'})`);
  }
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    // JSON.parse errors quote the input, which could include secret words.
    throw new CliError(`key file ${path} is not valid JSON (file damaged?)`);
  }
  if (typeof body?.['stele-key'] !== 'number' || body.scheme !== 'falcon1024') {
    throw new CliError(`${path} is not a Stele Falcon-1024 key file`);
  }
  if (body.network !== 'testnet' && body.network !== 'mainnet') throw new CliError(`${path} is for an unknown network`);
  return body;
}

/** Version and address, without the passphrase. */
export function inspectKeyFile(path: string): KeyFileInfo {
  const f = readKeyFile(path);
  return { version: f['stele-key'], address: typeof f.address === 'string' ? f.address : '', network: f.network };
}

/** Decrypt the key file and return a signer. */
export function loadAccount(path: string, passphrase: string): FalconAccount {
  const f = readKeyFile(path);
  if (f['stele-key'] !== 2) {
    throw new CliError(`${path} is not an encrypted Stele key (format ${f['stele-key']}); create one with stele keygen`);
  }
  const mnemonic = decrypt(f as KeyFileV2, passphrase);
  let keys;
  try {
    keys = derive(mnemonic);
  } catch {
    throw new CliError(`${path} holds an invalid mnemonic`);
  }
  if (f.address !== keys.address) throw new CliError(`${path}: stored address does not match the key (file damaged?)`);
  const sk = keys.privateKey;
  return {
    address: keys.address,
    publicKey: keys.publicKey,
    sign: async (bytes) => falcon1024.signCompressed(sk, bytes),
  };
}

