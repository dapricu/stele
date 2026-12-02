import { sha512 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8 } from './bytes.js';

/** Fingerprint algorithms this implementation supports (`alg` in note and receipt). */
export const SUPPORTED_ALGS = ['sha512'] as const;
export type FingerprintAlg = (typeof SUPPORTED_ALGS)[number];

export const HASH_LENGTH = 64;
export const SALT_LENGTH = 32;

/** Domain-separation prefixes (README: Protocol > Fingerprints and Merkle tree). */
export const LEAF_DOMAIN = utf8('stele-leaf');
export const NODE_DOMAIN = utf8('stele-node');

export function isSupportedAlg(alg: unknown): alg is FingerprintAlg {
  return typeof alg === 'string' && (SUPPORTED_ALGS as readonly string[]).includes(alg);
}

/** `h = SHA-512(file bytes)` */
export function fingerprint(fileBytes: Uint8Array): Uint8Array {
  return sha512(fileBytes);
}

/** 32 cryptographically random bytes from the platform CSPRNG (WebCrypto). */
export function generateSalt(): Uint8Array {
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (!c?.getRandomValues) {
    throw new Error('no secure random source available (globalThis.crypto.getRandomValues)');
  }
  return c.getRandomValues(new Uint8Array(SALT_LENGTH));
}

/** `leaf = SHA-512("stele-leaf" || salt || h)` */
export function leafHash(salt: Uint8Array, fileHash: Uint8Array): Uint8Array {
  if (salt.length !== SALT_LENGTH) throw new Error(`salt must be ${SALT_LENGTH} bytes`);
  if (fileHash.length !== HASH_LENGTH) throw new Error(`file hash must be ${HASH_LENGTH} bytes`);
  return sha512(concatBytes(LEAF_DOMAIN, salt, fileHash));
}

/** `node = SHA-512("stele-node" || left || right)` */
export function nodeHash(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.length !== HASH_LENGTH || right.length !== HASH_LENGTH) {
    throw new Error(`Merkle nodes must be ${HASH_LENGTH} bytes`);
  }
  return sha512(concatBytes(NODE_DOMAIN, left, right));
}
