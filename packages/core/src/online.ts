import { bytesEqual, concatBytes, utf8 } from './bytes.js';
import { findTransactionInBlock } from './block.js';
import { decodeNote, NOTE_PREFIX } from './note.js';
import { parseIdentity, type IdentityRef } from './identity-id.js';
import { confirmIdentity, type IdentityCheckEnv, type IdentityConfirmation } from './identity.js';
import { NETWORKS, type NetworkName, type Receipt } from './receipt.js';
import {
  REVOCATION_NOTE_SEARCH_PREFIX,
  revocationFromTransaction,
  revocationsCovering,
  type Revocation,
} from './revocation.js';
import { normalizeIndexerTransaction, verifyAttestation, type ChainTransaction, type FileDigest, type VerifyResult } from './verify.js';

/**
 * Online verification against Algorand (README: Protocol > Verification).
 * Uses only `fetch`, so it runs unchanged in Node.js and in browsers.
 *
 * Trust model:
 * - transactions are read from raw blocks served by algod; their txid is
 *   recomputed and their Falcon signature verified locally;
 * - with several algod nodes, all must serve identical bytes;
 * - indexers are only used to find rounds and candidate notes; every
 *   candidate is re-read from its own block before it is believed.
 */
export interface ChainSources {
  network: NetworkName;
  algodUrls: string[];
  /** API token for the FIRST algod node only. */
  algodToken?: string;
  indexerUrls: string[];
  fetch?: typeof fetch;
}

/** The check could not be completed (network, disagreeing nodes, incomplete search). */
export class UnavailableError extends Error {}

export const DEFAULT_ENDPOINTS: Record<NetworkName, { algod: string[]; indexer: string[] }> = {
  testnet: { algod: ['https://testnet-api.algonode.cloud'], indexer: ['https://testnet-idx.algonode.cloud'] },
  mainnet: { algod: ['https://mainnet-api.algonode.cloud'], indexer: ['https://mainnet-idx.algonode.cloud'] },
};

export function explorerTransactionUrl(network: NetworkName, txid: string): string {
  return `https://lora.algokit.io/${network}/transaction/${txid}`;
}
export function explorerAccountUrl(network: NetworkName, address: string): string {
  return `https://lora.algokit.io/${network}/account/${address}`;
}

const MAX_BLOCK_BYTES = 32 * 1024 * 1024;
const MAX_INDEXER_BYTES = 32 * 1024 * 1024;
const MAX_SEARCH_PAGES = 20;
const MAX_CANDIDATES = 2000;

/** Read a response body, refusing anything larger than `max` bytes. */
export async function readLimited(res: Response, max: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? NaN);
  if (declared > max) throw new UnavailableError(`response from ${res.url} is too large (${declared} bytes)`);
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      throw new UnavailableError(`response from ${res.url} is too large (over ${max} bytes)`);
    }
    chunks.push(value);
  }
  return concatBytes(...chunks);
}

function stripSlash(u: string): string {
  return u.replace(/\/+$/, '');
}

/** Reads transactions and searches notes, with a per-instance block cache. */
export class ChainReader {
  private readonly blocks = new Map<string, Uint8Array | undefined>();
  private readonly fetchFn: typeof fetch;
  readonly algodUrls: string[];
  readonly indexerUrls: string[];

  constructor(readonly sources: ChainSources) {
    this.fetchFn = sources.fetch ?? ((...a) => fetch(...a));
    this.algodUrls = sources.algodUrls.map(stripSlash);
    this.indexerUrls = sources.indexerUrls.map(stripSlash);
    if (this.algodUrls.length === 0) throw new Error('at least one algod node is needed');
  }

  private async rawBlock(nodeIndex: number, round: number): Promise<Uint8Array | undefined> {
    const url = this.algodUrls[nodeIndex]!;
    const key = `${url}|${round}`;
    if (this.blocks.has(key)) return this.blocks.get(key);
    const token = nodeIndex === 0 ? this.sources.algodToken : undefined;
    let res: Response;
    try {
      res = await this.fetchFn(`${url}/v2/blocks/${round}?format=msgpack`, {
        headers: { accept: 'application/msgpack', ...(token ? { 'X-Algo-API-Token': token } : {}) },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new UnavailableError(`cannot reach algod at ${url}: ${(e as Error).message}`);
    }
    let body: Uint8Array | undefined;
    if (res.status === 404) body = undefined;
    else if (!res.ok) throw new UnavailableError(`algod at ${url}: HTTP ${res.status} for block ${round}`);
    else body = await readLimited(res, MAX_BLOCK_BYTES);
    this.blocks.set(key, body);
    return body;
  }

  /** The transaction from block `round`, read from every node; all must agree. */
  async readFromBlock(txid: string, round: number): Promise<ChainTransaction | undefined> {
    const seen: { url: string; evidence?: Uint8Array; tx?: ChainTransaction }[] = [];
    for (let i = 0; i < this.algodUrls.length; i++) {
      const raw = await this.rawBlock(i, round);
      const found = raw ? findTransactionInBlock(raw, txid) : undefined;
      seen.push({ url: this.algodUrls[i]!, ...(found ? { evidence: found.evidence, tx: found.tx } : {}) });
    }
    const [first, ...rest] = seen;
    for (const other of rest) {
      const agree = first!.evidence && other.evidence ? bytesEqual(first!.evidence, other.evidence) : !first!.evidence && !other.evidence;
      if (!agree) {
        throw new UnavailableError(
          `algod nodes disagree about transaction ${txid} in block ${round} (${first!.url} vs ${other.url}); not trusting either`,
        );
      }
    }
    return first!.tx;
  }

  private async indexerJson(path: string): Promise<{ status: number; body?: any }> {
    const errors: string[] = [];
    for (const base of this.indexerUrls) {
      try {
        const res = await this.fetchFn(`${base}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
        if (res.status === 404) return { status: 404 };
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return { status: 200, body: JSON.parse(new TextDecoder().decode(await readLimited(res, MAX_INDEXER_BYTES))) };
      } catch (e) {
        errors.push(`${base}: ${(e as Error).message}`);
      }
    }
    throw new UnavailableError(`no indexer could answer:\n  ${errors.join('\n  ') || '(no indexer configured)'}`);
  }

  /**
   * Locate a transaction: the hinted round first (receipts carry one), then
   * the round an indexer reports. Undefined if it is in neither block.
   */
  async locate(txid: string, hintRound: number): Promise<ChainTransaction | undefined> {
    if (hintRound > 0) {
      const tx = await this.readFromBlock(txid, hintRound);
      if (tx) return tx;
    }
    const { status, body } = await this.indexerJson(`/v2/transactions/${encodeURIComponent(txid)}`);
    if (status === 404) return undefined;
    const round = normalizeIndexerTransaction(body).confirmedRound;
    if (round === hintRound) return undefined;
    return this.readFromBlock(txid, round);
  }

  /**
   * Every payment by `address` whose note starts with `prefix`, each re-read
   * from its block. Fails closed: if the search cannot be completed, it
   * throws rather than return a partial list.
   */
  async searchNotes(address: string, prefix: Uint8Array): Promise<ChainTransaction[]> {
    const b64 = btoa(String.fromCharCode(...prefix));
    const candidates = new Map<string, number>();
    let next: string | undefined;
    let complete = false;
    for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
      const q = `?tx-type=pay&limit=1000&note-prefix=${encodeURIComponent(b64)}${next ? `&next=${encodeURIComponent(next)}` : ''}`;
      const { status, body } = await this.indexerJson(`/v2/accounts/${address}/transactions${q}`);
      if (status === 404) {
        complete = true;
        break;
      }
      const txs: any[] = body?.transactions ?? [];
      for (const t of txs) {
        if (t?.sender === address && typeof t.id === 'string' && typeof t['confirmed-round'] === 'number') {
          candidates.set(t.id, t['confirmed-round']);
        }
      }
      next = body?.['next-token'];
      if (!next || txs.length === 0) {
        complete = true;
        break;
      }
    }
    if (!complete || candidates.size > MAX_CANDIDATES) {
      throw new UnavailableError(
        `the address has too many candidate notes (over ${MAX_CANDIDATES}) to check them all; the search cannot be completed`,
      );
    }
    const out: ChainTransaction[] = [];
    for (const [id, round] of candidates) {
      const tx = await this.readFromBlock(id, round);
      if (tx) out.push(tx);
    }
    return out;
  }
}

/** Revocations published by `address`, each checked in its own block. */
export async function findRevocations(reader: ChainReader, address: string): Promise<Revocation[]> {
  const txs = await reader.searchNotes(address, REVOCATION_NOTE_SEARCH_PREFIX);
  return txs.map((tx) => revocationFromTransaction(tx, address)).filter((r): r is Revocation => r !== undefined);
}

/** Leading bytes of canonical identity notes: prefix, 2-entry map, key. */
export const LINK_NOTE_SEARCH_PREFIX = concatBytes(NOTE_PREFIX, new Uint8Array([0x82, 0xa4]), utf8('link'));
export const UNLINK_NOTE_SEARCH_PREFIX = concatBytes(NOTE_PREFIX, new Uint8Array([0x82, 0xa6]), utf8('unlink'));

/** An identity the address currently declares on-chain. */
export interface IdentityClaim {
  ref: IdentityRef;
  /** Round and transaction of the latest `link` for this identity. */
  round: number;
  txid: string;
  declaredAt?: Date;
}

/**
 * Identities currently declared by `address`: for each identity, the latest
 * link/unlink note decides. Notes confirmed after a revocation's round are
 * ignored (whoever holds a revoked key must not be able to change them).
 */
export async function findIdentityClaims(reader: ChainReader, address: string, revocations: Revocation[] = []): Promise<IdentityClaim[]> {
  const cutoff = revocations.length ? Math.min(...revocations.map((r) => r.revokeAfter)) : Infinity;
  const txs = [
    ...(await reader.searchNotes(address, LINK_NOTE_SEARCH_PREFIX)),
    ...(await reader.searchNotes(address, UNLINK_NOTE_SEARCH_PREFIX)),
  ];
  const events: { action: 'link' | 'unlink'; ref: IdentityRef; tx: ChainTransaction }[] = [];
  for (const tx of txs) {
    if (tx.type !== 'pay' || tx.sender !== address || tx.receiver !== address || tx.amount !== 0n || tx.closeRemainderTo) continue;
    if (tx.confirmedRound > cutoff) continue;
    if (tx.signature.kind !== 'pq' || tx.signature.verified !== true) continue; // only Falcon-authorised declarations count
    try {
      const note = decodeNote(tx.note);
      if (note.kind === 'link' || note.kind === 'unlink') events.push({ action: note.kind, ref: parseIdentity(note.id), tx });
    } catch {
      /* not an identity note */
    }
  }
  events.sort((a, b) => a.tx.confirmedRound - b.tx.confirmedRound || a.tx.id.localeCompare(b.tx.id));
  const state = new Map<string, IdentityClaim | undefined>();
  for (const e of events) {
    state.set(
      e.ref.id,
      e.action === 'link'
        ? {
            ref: e.ref,
            round: e.tx.confirmedRound,
            txid: e.tx.id,
            ...(e.tx.roundTime !== undefined ? { declaredAt: new Date(e.tx.roundTime * 1000) } : {}),
          }
        : undefined,
    );
  }
  return [...state.values()].filter((c): c is IdentityClaim => c !== undefined);
}

export interface IdentityStatus extends IdentityClaim {
  confirmation: IdentityConfirmation;
}

/** Declared identities with the other direction checked (the identity lists the address). */
export async function checkIdentities(
  reader: ChainReader,
  address: string,
  revocations: Revocation[],
  env: IdentityCheckEnv,
): Promise<IdentityStatus[]> {
  const claims = await findIdentityClaims(reader, address, revocations);
  const out: IdentityStatus[] = [];
  for (const c of claims) out.push({ ...c, confirmation: await confirmIdentity(c.ref, address, env) });
  return out;
}

export interface OnlineVerifyOptions {
  sources: ChainSources;
  skipRevocationCheck?: boolean;
  /** How to confirm identities; false skips the identity lookup. */
  identity?: IdentityCheckEnv | false;
}

export interface OnlineVerification {
  result: VerifyResult;
  revokedBy: Revocation[];
  revocationCheck: 'checked' | 'skipped' | 'not-applicable';
  identities: IdentityStatus[];
  identityCheck: 'checked' | 'skipped' | 'unavailable' | 'not-applicable';
  identityError?: string;
  nodes: number;
}

/**
 * Full verification of a file (bytes or SHA-512) against its receipt.
 * Throws UnavailableError when the answer cannot be determined; never
 * returns VALID on a partial check (revocations are fail-closed).
 * Identities are informational: a failed identity lookup is reported, not fatal.
 */
export async function verifyOnline(file: Uint8Array | FileDigest, receipt: Receipt, opts: OnlineVerifyOptions): Promise<OnlineVerification> {
  if (receipt.network !== opts.sources.network) {
    throw new UnavailableError(`the receipt is for ${receipt.network}, but the endpoints are for ${opts.sources.network}`);
  }
  const reader = new ChainReader(opts.sources);
  const base = { revokedBy: [] as Revocation[], identities: [] as IdentityStatus[], nodes: reader.algodUrls.length };
  const tx = await reader.locate(receipt.txid, receipt.round);
  const result: VerifyResult = tx
    ? verifyAttestation(file, receipt, tx, { requireLocalSignatureCheck: true })
    : { valid: false, reason: `transaction ${receipt.txid} was not found as a signed transaction on ${NETWORKS[receipt.network].genesisId} (it may not exist, or be an inner transaction created by a contract, which cannot be an attestation)` };
  if (!result.valid) return { ...base, result, revocationCheck: 'not-applicable', identityCheck: 'not-applicable' };

  let revocations: Revocation[] = [];
  let revocationCheck: OnlineVerification['revocationCheck'] = 'skipped';
  if (!opts.skipRevocationCheck) {
    revocations = await findRevocations(reader, result.signer);
    revocationCheck = 'checked';
  }
  const revokedBy = revocationsCovering(result.round, revocations);

  if (opts.identity === false || opts.identity === undefined) {
    return { ...base, result, revokedBy, revocationCheck, identityCheck: 'skipped' };
  }
  try {
    const identities = await checkIdentities(reader, result.signer, revocations, opts.identity);
    return { ...base, result, revokedBy, revocationCheck, identities, identityCheck: 'checked' };
  } catch (e) {
    return { ...base, result, revokedBy, revocationCheck, identityCheck: 'unavailable', identityError: (e as Error).message };
  }
}
