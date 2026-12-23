import { bytesEqual, concatBytes, utf8 } from './bytes.js';
import { UnavailableError, readLimited } from './http.js';
import { findTransactionInBlock } from './block.js';
import { decodeNote, NOTE_PREFIX } from './note.js';
import { parseIdentity, type IdentityRef } from './identity-id.js';
import { confirmIdentity, type IdentityCheckEnv, type IdentityConfirmation } from './identity.js';
import { NETWORKS, type NetworkName, type Receipt } from './receipt.js';
import { logNoteSearchPrefix, logRoots, readLogAnchor, type LogAnchor, type LogChain, type OnChainAnchor } from './log.js';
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
/** Anchors of one log: over ten years of hourly ones. */
const MAX_LOG_PAGES = 100;
/** An indexer runs a few seconds behind the chain: how often, and how long, to wait for it. */
const INDEXER_WAITS = 4;
const INDEXER_WAIT_MS = 2000;
/** Blocks read at the same time when checking a list of transactions. */
const BLOCK_CONCURRENCY = 8;
/** A signer can declare any number of identities, and each one is a request to a server of their choice. */
const MAX_IDENTITY_CHECKS = 10;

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

  private async rawBlock(nodeIndex: number, round: number, keep: boolean): Promise<Uint8Array | undefined> {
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
    if (keep) this.blocks.set(key, body);
    return body;
  }

  /**
   * The transaction from block `round`, read from every node; all must agree.
   * `keep: false` does not cache the blocks, for long lists of them.
   */
  async readFromBlock(txid: string, round: number, keep = true): Promise<ChainTransaction | undefined> {
    const seen: { url: string; evidence?: Uint8Array; tx?: ChainTransaction }[] = [];
    for (let i = 0; i < this.algodUrls.length; i++) {
      const raw = await this.rawBlock(i, round, keep);
      const found = raw ? findTransactionInBlock(raw, txid) : undefined;
      if (found && found.tx.confirmedRound !== round) {
        throw new UnavailableError(`algod at ${this.algodUrls[i]} served a different block (${found.tx.confirmedRound}) when asked for ${round}`);
      }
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

  /**
   * A transaction that an indexer lists. If it cannot be read (nodes that only
   * keep recent blocks answer 404 for older ones), that is a failure and never
   * "there is no such transaction": it could be a revocation.
   */
  private async readListed(txid: string, round: number): Promise<ChainTransaction> {
    const tx = await this.readFromBlock(txid, round, false);
    if (!tx) throw new UnavailableError(`cannot read transaction ${txid} from block ${round}, where the indexer lists it; use an algod node that keeps all blocks`);
    return tx;
  }

  async readAllListed(candidates: Iterable<[string, number]>): Promise<ChainTransaction[]> {
    return mapLimit([...candidates], BLOCK_CONCURRENCY, ([txid, round]) => this.readListed(txid, round));
  }

  /** `mayBeMissing`: a 404 is an answer (no such transaction). Otherwise it means this is not a working indexer. */
  private async indexerJson(path: string, mayBeMissing: boolean): Promise<{ status: number; body?: any }> {
    const errors: string[] = [];
    for (const base of this.indexerUrls) {
      try {
        const res = await this.fetchFn(`${base}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
        if (res.status === 404 && mayBeMissing) return { status: 404 };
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
   * the round an indexer reports. Undefined if it is in neither block; it
   * throws if the block that should hold it cannot be read.
   */
  async locate(txid: string, hintRound: number, keep = true): Promise<ChainTransaction | undefined> {
    if (hintRound > 0) {
      const tx = await this.readFromBlock(txid, hintRound, keep);
      if (tx) return tx;
    }
    const { status, body } = await this.indexerJson(`/v2/transactions/${encodeURIComponent(txid)}`, true);
    if (status === 404) return undefined;
    const round = normalizeIndexerTransaction(body).confirmedRound;
    const tx = round === hintRound ? undefined : await this.readFromBlock(txid, round, keep);
    if (!tx && !(await this.rawBlock(0, round, keep))) {
      throw new UnavailableError(`algod at ${this.algodUrls[0]} does not have block ${round}, which holds the transaction; use a node that keeps all blocks`);
    }
    return tx;
  }

  /**
   * Every payment by `address` whose note starts with `prefix`, each re-read
   * from its block. Fails closed: if the search cannot be completed, it
   * throws rather than return a partial list, or one from an indexer that has
   * not read as far as round `upTo`.
   */
  async searchNotes(address: string, prefix: Uint8Array, upTo = 0): Promise<ChainTransaction[]> {
    const { candidates } = await this.searchCandidates(address, prefix, MAX_SEARCH_PAGES, MAX_CANDIDATES, upTo);
    return this.readAllListed(candidates);
  }

  /**
   * What an indexer lists for that search: ids and rounds, NOT yet checked in
   * their blocks. Fails closed too. `indexerRound` is how far the indexer had
   * read; anything later may be missing.
   */
  async searchCandidates(
    address: string,
    prefix: Uint8Array,
    maxPages: number,
    maxCandidates: number,
    upTo = 0,
  ): Promise<{ candidates: Map<string, number>; indexerRound: number }> {
    for (let wait = 0; ; wait++) {
      const found = await this.searchOnce(address, prefix, maxPages, maxCandidates);
      if (found.indexerRound >= upTo) return found;
      if (wait === INDEXER_WAITS) {
        throw new UnavailableError(
          `the indexer has only read up to round ${found.indexerRound}, and round ${upTo} is needed to look for revocations and later notes`,
        );
      }
      await new Promise((ok) => setTimeout(ok, INDEXER_WAIT_MS));
    }
  }

  private async searchOnce(
    address: string,
    prefix: Uint8Array,
    maxPages: number,
    maxCandidates: number,
  ): Promise<{ candidates: Map<string, number>; indexerRound: number }> {
    let indexerRound = Infinity;
    const b64 = btoa(String.fromCharCode(...prefix));
    const candidates = new Map<string, number>();
    let next: string | undefined;
    let complete = false;
    for (let page = 0; page < maxPages; page++) {
      const q = `?tx-type=pay&limit=1000&note-prefix=${encodeURIComponent(b64)}${next ? `&next=${encodeURIComponent(next)}` : ''}`;
      const { body } = await this.indexerJson(`/v2/accounts/${address}/transactions${q}`, false);
      if (typeof body?.['current-round'] !== 'number' || !Array.isArray(body.transactions)) {
        throw new UnavailableError('the indexer gave an answer that is not a list of transactions; check its address');
      }
      indexerRound = Math.min(indexerRound, body['current-round']);
      const txs: any[] = body.transactions;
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
    if (!complete || candidates.size > maxCandidates) {
      throw new UnavailableError(
        `the address has too many candidate notes (over ${maxCandidates}) to check them all; the search cannot be completed`,
      );
    }
    return { candidates, indexerRound: Number.isFinite(indexerRound) ? indexerRound : 0 };
  }
}

/** Revocations published by `address`, each checked in its own block. The indexer must have read as far as round `upTo`. */
export async function findRevocations(reader: ChainReader, address: string, upTo = 0): Promise<Revocation[]> {
  const txs = await reader.searchNotes(address, REVOCATION_NOTE_SEARCH_PREFIX, upTo);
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
  const recent = [...claims].sort((a, b) => b.round - a.round);
  return mapLimit(recent, MAX_IDENTITY_CHECKS, async (c, i) => ({
    ...c,
    confirmation:
      i < MAX_IDENTITY_CHECKS
        ? await confirmIdentity(c.ref, address, env)
        : { status: 'unavailable' as const, detail: `not checked: only the last ${MAX_IDENTITY_CHECKS} declared identities are` },
  }));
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
    revocations = await findRevocations(reader, result.signer, result.round);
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

// ---------------------------------------------------------------------------
// Logs

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Anchors of a log that exist on-chain, apart from the transactions in
 * `known`. Each is checked in its own block before it is believed.
 */
export async function findLogAnchors(
  reader: ChainReader,
  signer: string,
  id: Uint8Array,
  known: ReadonlySet<string> = new Set(),
  upTo = 0,
): Promise<{ others: OnChainAnchor[]; listed: ReadonlySet<string>; indexerRound: number }> {
  const { candidates, indexerRound } = await reader.searchCandidates(signer, logNoteSearchPrefix(id), MAX_LOG_PAGES, MAX_LOG_PAGES * 1000, upTo);
  const unknown = await reader.readAllListed([...candidates].filter(([txid]) => !known.has(txid)));
  const read = unknown.map((tx) => readLogAnchor(tx, { network: reader.sources.network, signer, id }));
  const others = read.flatMap((r) => ('anchor' in r ? [r.anchor] : [])).sort((a, b) => a.seq - b.seq || a.round - b.round);
  return { others, listed: new Set(candidates.keys()), indexerRound };
}

export interface CheckedAnchor extends LogAnchor {
  timestamp?: Date;
  /** Set if this anchor is not on-chain as the log file says. */
  problem?: string;
  /** Confirmed after the round of a revocation by the signer. */
  revoked: boolean;
}

export interface OnlineLogVerification {
  anchors: CheckedAnchor[];
  authorizer?: string;
  /** Anchors on-chain with later numbers than the log file knows: it is out of date, or was cut short. */
  newer: OnChainAnchor[];
  /** Different anchors on-chain with a number the log file already uses: two histories were published. */
  conflicts: OnChainAnchor[];
  revokedBy: Revocation[];
  revocationCheck: 'checked' | 'skipped';
  /** Whether the chain was searched for `newer` and `conflicts`. */
  completenessCheck: 'checked' | 'skipped';
  identities: IdentityStatus[];
  identityCheck: 'checked' | 'skipped' | 'unavailable';
  identityError?: string;
  nodes: number;
}

/**
 * Check a log's anchors against Algorand. The caller compares the file itself
 * with `size` and `hash` of each anchor. Throws UnavailableError when the
 * answer cannot be determined.
 */
export async function verifyLogOnline(
  chain: LogChain,
  opts: OnlineVerifyOptions & { onProgress?: (done: number, total: number) => void },
): Promise<OnlineLogVerification> {
  if (chain.network !== opts.sources.network) {
    throw new UnavailableError(`the log is for ${chain.network}, but the endpoints are for ${opts.sources.network}`);
  }
  const reader = new ChainReader(opts.sources);
  const roots = logRoots(chain);
  const want = { network: chain.network, signer: chain.signer, id: chain.id };
  let authorizer: string | undefined;
  let done = 0;
  const anchors = await mapLimit(chain.anchors, BLOCK_CONCURRENCY, async (a, i): Promise<CheckedAnchor> => {
    const tx = await reader.locate(a.txid, a.round, false);
    opts.onProgress?.(++done, chain.anchors.length);
    if (!tx) return { ...a, revoked: false, problem: `transaction ${a.txid} was not found` };
    const read = readLogAnchor(tx, want);
    if ('reason' in read) return { ...a, revoked: false, problem: read.reason };
    const { seq, root, round, timestamp } = read.anchor;
    if (i === chain.anchors.length - 1) authorizer = read.anchor.authorizer;
    const at = { ...a, round, ...(timestamp ? { timestamp } : {}), revoked: false };
    if (seq !== a.seq) return { ...at, problem: `transaction ${a.txid} is anchor ${seq}, not ${a.seq}` };
    if (!bytesEqual(root, roots[i]!)) return { ...at, problem: 'the log file does not match what was signed in this anchor or an earlier one' };
    return at;
  });
  for (let i = 1; i < anchors.length; i++) {
    if (!anchors[i]!.problem && anchors[i]!.round < anchors[i - 1]!.round) anchors[i]!.problem = 'confirmed before the anchor that precedes it';
  }

  const base = {
    anchors,
    ...(authorizer ? { authorizer } : {}),
    newer: [] as OnChainAnchor[],
    conflicts: [] as OnChainAnchor[],
    revokedBy: [] as Revocation[],
    identities: [] as IdentityStatus[],
    nodes: reader.algodUrls.length,
  };
  if (opts.skipRevocationCheck) {
    return { ...base, revocationCheck: 'skipped', completenessCheck: 'skipped', identityCheck: 'skipped' };
  }
  // Only rounds read from the chain: the log file could claim any.
  const lastRound = Math.max(0, ...anchors.filter((a) => !a.problem).map((a) => a.round));
  const revocations = await findRevocations(reader, chain.signer, lastRound);
  const cutoff = revocations.length ? Math.min(...revocations.map((r) => r.revokeAfter)) : Infinity;
  for (const a of anchors) a.revoked = a.round > cutoff;
  const revokedBy = revocationsCovering(lastRound, revocations);

  // Whoever holds a revoked key must not be able to discredit the log: ignore what came after.
  const { others, listed } = await findLogAnchors(reader, chain.signer, chain.id, new Set(chain.anchors.map((a) => a.txid)), lastRound);
  const unlisted = anchors.find((a) => !a.problem && !listed.has(a.txid));
  if (unlisted) {
    throw new UnavailableError(`the indexer does not list anchor ${unlisted.seq}, which is on-chain, so it may be hiding others; use another indexer`);
  }
  const live = others.filter((o) => o.round <= cutoff);
  const last = chain.anchors.length;
  const checked = {
    ...base,
    newer: live.filter((o) => o.seq > last),
    conflicts: live.filter((o) => o.seq <= last),
    revokedBy,
    revocationCheck: 'checked' as const,
    completenessCheck: 'checked' as const,
  };
  if (!opts.identity) return { ...checked, identityCheck: 'skipped' };
  try {
    return { ...checked, identities: await checkIdentities(reader, chain.signer, revocations, opts.identity), identityCheck: 'checked' };
  } catch (e) {
    return { ...checked, identityCheck: 'unavailable', identityError: (e as Error).message };
  }
}
