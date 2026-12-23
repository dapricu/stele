import { decode, encode } from '@msgpack/msgpack';
import { bytesEqual, concatBytes, utf8 } from './bytes.js';
import { HASH_LENGTH, isSupportedAlg, type FingerprintAlg } from './hash.js';
import { parseIdentity } from './identity-id.js';

/**
 * On-chain note format (README: Protocol > On-chain note):
 *   "stele1:" + msgpack({ v, alg, root, n, tag? })
 *
 * Encoding: map keys are written in
 * sorted order and integers/strings use the smallest msgpack form, i.e.
 * canonical msgpack the same way Algorand encodes its own structures. This
 * makes note bytes reproducible (see test-vectors/).
 *
 * Decoders accept ONLY canonical notes: re-encoding what was decoded must
 * give back the exact bytes. That rejects duplicate keys, unknown keys, other
 * key orders and non-minimal encodings, so every implementation reads the
 * same note the same way (no parser differences), and every revocation can
 * be found by its fixed prefix.
 */

export const NOTE_PREFIX = utf8('stele1:');
export const PROTOCOL_VERSION = 1;
export const MAX_NOTE_BYTES = 1024; // Algorand note field limit
export const MAX_TAG_BYTES = 32;

export interface AttestationNote {
  kind: 'attestation';
  v: number;
  alg: FingerprintAlg;
  root: Uint8Array;
  n: number;
  tag?: string;
}

/** Revocation note (README: Protocol > Revocation). */
export interface RevocationNote {
  kind: 'revocation';
  v: number;
  revokeAfter: number;
}

/**
 * Identity declaration (README: Protocol > Identity): the address declares
 * (`link`) or withdraws (`unlink`) an external identity. Only half of the
 * proof: the identity must also list the address (checked off-chain).
 */
export interface IdentityNote {
  kind: 'link' | 'unlink';
  v: number;
  /** Canonical identity string, e.g. "orcid:0000-0002-1825-0097". */
  id: string;
}

/** Log anchor (README: Protocol > Logs). `log` and `seq` are public on purpose. */
export interface LogNote {
  kind: 'log';
  v: number;
  alg: FingerprintAlg;
  /** Which log this anchors: 32 random bytes chosen with its first anchor. */
  log: Uint8Array;
  root: Uint8Array;
  /** 1 for the first anchor, then 2, 3… */
  seq: number;
}

export const LOG_ID_LENGTH = 32;

export type SteleNote = AttestationNote | RevocationNote | IdentityNote | LogNote;

export class NoteError extends Error {}

export function encodeAttestationNote(input: {
  root: Uint8Array;
  n: number;
  alg?: FingerprintAlg;
  tag?: string;
}): Uint8Array {
  const alg = input.alg ?? 'sha512';
  if (!isSupportedAlg(alg)) throw new NoteError(`unsupported alg ${String(alg)}`);
  if (input.root.length !== HASH_LENGTH) throw new NoteError(`root must be ${HASH_LENGTH} bytes`);
  if (!Number.isSafeInteger(input.n) || input.n < 1) throw new NoteError('n must be an integer >= 1');
  const body: Record<string, unknown> = { v: PROTOCOL_VERSION, alg, root: input.root, n: input.n };
  if (input.tag !== undefined) {
    validateTag(input.tag);
    body.tag = input.tag;
  }
  return finish(body);
}

export function encodeRevocationNote(revokeAfter: number): Uint8Array {
  if (!Number.isSafeInteger(revokeAfter) || revokeAfter < 0) {
    throw new NoteError('revoke_after must be a non-negative integer round');
  }
  return finish({ v: PROTOCOL_VERSION, revoke_after: revokeAfter });
}

export function encodeIdentityNote(action: 'link' | 'unlink', identity: string): Uint8Array {
  let ref;
  try {
    ref = parseIdentity(identity);
  } catch (e) {
    throw new NoteError((e as Error).message);
  }
  if (ref.id !== identity) throw new NoteError(`identity must be written canonically as "${ref.id}"`);
  return finish({ v: PROTOCOL_VERSION, [action]: ref.id });
}

export function encodeLogNote(input: { log: Uint8Array; root: Uint8Array; seq: number }): Uint8Array {
  if (input.log.length !== LOG_ID_LENGTH) throw new NoteError(`log must be ${LOG_ID_LENGTH} bytes`);
  if (input.root.length !== HASH_LENGTH) throw new NoteError(`root must be ${HASH_LENGTH} bytes`);
  if (!Number.isSafeInteger(input.seq) || input.seq < 1) throw new NoteError('seq must be an integer >= 1');
  return finish({ v: PROTOCOL_VERSION, alg: 'sha512', log: input.log, root: input.root, seq: input.seq });
}

function finish(body: Record<string, unknown>): Uint8Array {
  const note = concatBytes(NOTE_PREFIX, encode(body, { sortKeys: true }));
  if (note.length > MAX_NOTE_BYTES) throw new NoteError('note exceeds 1024 bytes');
  return note;
}

function validateTag(tag: unknown): asserts tag is string {
  if (typeof tag !== 'string') throw new NoteError('tag must be a string');
  if (utf8(tag).length > MAX_TAG_BYTES) throw new NoteError(`tag must be at most ${MAX_TAG_BYTES} UTF-8 bytes`);
}

/** True if the note starts with the `stele1:` prefix. */
export function hasStelePrefix(note: Uint8Array): boolean {
  return note.length >= NOTE_PREFIX.length && bytesEqual(note.subarray(0, NOTE_PREFIX.length), NOTE_PREFIX);
}

/** Decode and validate a Stele note. Throws NoteError with a readable reason. */
export function decodeNote(note: Uint8Array): SteleNote {
  if (note.length > MAX_NOTE_BYTES) throw new NoteError('note exceeds 1024 bytes');
  if (!hasStelePrefix(note)) throw new NoteError('note does not start with "stele1:"');
  let body: unknown;
  try {
    body = decode(note.subarray(NOTE_PREFIX.length));
  } catch (e) {
    throw new NoteError(`note body is not valid msgpack: ${(e as Error).message}`);
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body) || body instanceof Uint8Array) {
    throw new NoteError('note body is not a msgpack map');
  }
  const m = body as Record<string, unknown>;
  if (m.v !== PROTOCOL_VERSION) throw new NoteError(`unsupported protocol version v=${JSON.stringify(m.v) ?? typeof m.v}`);

  for (const action of ['link', 'unlink'] as const) {
    if (action in m) {
      const id = m[action];
      if (typeof id !== 'string') throw new NoteError(`${action} must be a string`);
      let canonical;
      try {
        canonical = encodeIdentityNote(action, id);
      } catch (e) {
        throw new NoteError(`${action}: ${(e as Error).message}`);
      }
      requireCanonical(note, canonical);
      return { kind: action, v: m.v, id };
    }
  }

  if ('revoke_after' in m) {
    const r = m.revoke_after;
    if (typeof r !== 'number' || !Number.isSafeInteger(r) || r < 0) {
      throw new NoteError('revoke_after must be a non-negative integer');
    }
    requireCanonical(note, encodeRevocationNote(r));
    return { kind: 'revocation', v: m.v, revokeAfter: r };
  }

  if ('log' in m) {
    if (!(m.log instanceof Uint8Array) || !(m.root instanceof Uint8Array)) throw new NoteError('log and root must be binary');
    if (typeof m.seq !== 'number') throw new NoteError('seq must be an integer >= 1');
    if (!isSupportedAlg(m.alg)) throw new NoteError(`unsupported fingerprint alg ${JSON.stringify(m.alg)}`);
    requireCanonical(note, encodeLogNote({ log: m.log, root: m.root, seq: m.seq }));
    return { kind: 'log', v: m.v, alg: m.alg, log: m.log, root: m.root, seq: m.seq };
  }

  if (!isSupportedAlg(m.alg)) throw new NoteError(`unsupported fingerprint alg ${JSON.stringify(m.alg)}`);
  if (!(m.root instanceof Uint8Array) || m.root.length !== HASH_LENGTH) {
    throw new NoteError(`root must be ${HASH_LENGTH} bytes of binary`);
  }
  if (typeof m.n !== 'number' || !Number.isSafeInteger(m.n) || m.n < 1) {
    throw new NoteError('n must be an integer >= 1');
  }
  const out: AttestationNote = { kind: 'attestation', v: m.v, alg: m.alg, root: m.root, n: m.n };
  if ('tag' in m) {
    validateTag(m.tag);
    out.tag = m.tag;
  }
  requireCanonical(note, encodeAttestationNote({ root: out.root, n: out.n, alg: out.alg, tag: out.tag }));
  return out;
}

function requireCanonical(note: Uint8Array, canonical: Uint8Array): void {
  if (!bytesEqual(note, canonical)) {
    throw new NoteError('note is not canonical msgpack (unexpected keys, key order, duplicates or encoding)');
  }
}
