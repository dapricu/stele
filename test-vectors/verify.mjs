/**
 * A second, independent Stele verifier, written from the "Protocol" section of
 * the README alone. It shares no code with @stele/core and does not use
 * algosdk: only node:crypto and a Falcon-1024 library. If the two ever
 * disagree, either the code or the README is wrong.
 *
 *   node test-vectors/verify.mjs <file> [receipt or log file]
 *
 * It checks receipts, logs and revocations against one algod node and one
 * indexer (ALGOD and INDEXER, AlgoNode by default). It is a reference to read
 * and to test with, not a replacement for `stele verify`: no identities, no
 * folders, no several nodes.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(new URL('../packages/core/package.json', import.meta.url));
const { falcon1024 } = await import(pathToFileURL(require.resolve('@algorandfoundation/falcon-wasm')).href);

const GENESIS = {
  mainnet: 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=',
  testnet: 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=',
};

const sha512 = (...parts) => createHash('sha512').update(Buffer.concat(parts)).digest();
const sha512_256 = (...parts) => createHash('sha512-256').update(Buffer.concat(parts)).digest();
const ascii = (s) => Buffer.from(s, 'latin1');
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};
class Invalid extends Error {}
const must = (ok, why) => {
  if (!ok) throw new Invalid(why);
};

// --- msgpack: just what blocks and notes use. Integers become BigInt. ---
export function decode(buf) {
  let p = 0;
  const take = (n) => {
    if (p + n > buf.length) throw new Error('msgpack: cut short');
    return buf.subarray(p, (p += n));
  };
  const uint = (n) => BigInt('0x' + take(n).toString('hex'));
  const map = (n) => {
    const m = new Map();
    for (let i = 0; i < n; i++) {
      const k = value();
      const key = Buffer.isBuffer(k) ? k.toString('latin1') : k;
      if (m.has(key)) throw new Error('msgpack: duplicate key');
      m.set(key, value());
    }
    return m;
  };
  const array = (n) => Array.from({ length: n }, value);
  function value() {
    const c = take(1)[0];
    if (c < 0x80) return BigInt(c);
    if (c < 0x90) return map(c & 15);
    if (c < 0xa0) return array(c & 15);
    if (c < 0xc0) return take(c & 31).toString('utf8');
    if (c >= 0xe0) return BigInt(c - 256);
    switch (c) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: return Buffer.from(take(Number(uint(1))));
      case 0xc5: return Buffer.from(take(Number(uint(2))));
      case 0xc6: return Buffer.from(take(Number(uint(4))));
      case 0xcc: return uint(1);
      case 0xcd: return uint(2);
      case 0xce: return uint(4);
      case 0xcf: return uint(8);
      case 0xd0: return BigInt.asIntN(8, uint(1));
      case 0xd1: return BigInt.asIntN(16, uint(2));
      case 0xd2: return BigInt.asIntN(32, uint(4));
      case 0xd3: return BigInt.asIntN(64, uint(8));
      case 0xd9: return take(Number(uint(1))).toString('utf8');
      case 0xda: return take(Number(uint(2))).toString('utf8');
      case 0xdb: return take(Number(uint(4))).toString('utf8');
      case 0xdc: return array(Number(uint(2)));
      case 0xdd: return array(Number(uint(4)));
      case 0xde: return map(Number(uint(2)));
      case 0xdf: return map(Number(uint(4)));
      default: throw new Error(`msgpack: type 0x${c.toString(16)}`);
    }
  }
  const out = value();
  if (p !== buf.length) throw new Error('msgpack: bytes left over');
  return out;
}

/** Canonical: sorted keys, smallest forms. */
export function encode(v) {
  const head = (n, small, base, codes) => {
    if (small !== undefined && n < small) return Buffer.from([base | n]);
    for (const [bytes, code] of codes) {
      if (n < 2 ** (8 * bytes)) {
        const b = Buffer.alloc(1 + bytes);
        b[0] = code;
        b.writeUIntBE(n, 1, bytes);
        return b;
      }
    }
    throw new Error('msgpack: too long');
  };
  if (typeof v === 'boolean') return Buffer.from([v ? 0xc3 : 0xc2]);
  if (typeof v === 'number' || typeof v === 'bigint') {
    const n = BigInt(v);
    if (n < 0n) throw new Error('msgpack: negative');
    if (n < 128n) return Buffer.from([Number(n)]);
    if (n < 2n ** 32n) return head(Number(n), undefined, 0, [[1, 0xcc], [2, 0xcd], [4, 0xce]]);
    return Buffer.concat([Buffer.from([0xcf]), u64(n)]);
  }
  if (typeof v === 'string') {
    const b = Buffer.from(v, 'utf8');
    return Buffer.concat([head(b.length, 32, 0xa0, [[1, 0xd9], [2, 0xda], [4, 0xdb]]), b]);
  }
  if (Buffer.isBuffer(v)) return Buffer.concat([head(v.length, undefined, 0, [[1, 0xc4], [2, 0xc5], [4, 0xc6]]), v]);
  if (Array.isArray(v)) return Buffer.concat([head(v.length, 16, 0x90, [[2, 0xdc], [4, 0xdd]]), ...v.map(encode)]);
  const keys = [...v.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return Buffer.concat([head(keys.length, 16, 0x80, [[2, 0xde], [4, 0xdf]]), ...keys.flatMap((k) => [encode(k), encode(v.get(k))])]);
}

// --- Algorand addresses and transaction ids ---
function base32(buf) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...buf].map((b) => b.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{1,5}/g).map((g) => A[parseInt(g.padEnd(5, '0'), 2)]).join('');
}
const address = (raw) => base32(Buffer.concat([raw, sha512_256(raw).subarray(28)]));

/** Could these 32 bytes be an Ed25519 public key? (Is there an x for this y on the curve?) */
function onEd25519(raw) {
  const P = 2n ** 255n - 19n;
  const mod = (a) => ((a % P) + P) % P;
  const pow = (b, e) => {
    let r = 1n;
    for (b = mod(b); e > 0n; e >>= 1n, b = mod(b * b)) if (e & 1n) r = mod(r * b);
    return r;
  };
  const y = mod(BigInt('0x' + Buffer.from(raw).reverse().toString('hex')) & (2n ** 255n - 1n));
  const d = mod(-121665n * pow(121666n, P - 2n));
  const x2 = mod(mod(y * y - 1n) * pow(d * y * y + 1n, P - 2n));
  return x2 === 0n || pow(x2, (P - 1n) / 2n) === 1n;
}

function falconAddress(scheme, publicKey) {
  for (let salt = 0; salt < 256; salt++) {
    const raw = sha512_256(ascii('PQA'), ascii(scheme), Buffer.from([salt]), publicKey);
    if (!onEd25519(raw)) return { address: address(raw), salt };
  }
  throw new Error('no salt');
}

// --- Reading the chain ---
async function get(url, type) {
  const res = await fetch(url, { headers: { accept: type }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** The transaction with this id in a raw block, if it is there, with everything about it checked. */
export function readBlock(raw, txid, network, signer) {
  const block = decode(raw).get('block');
  for (const stib of block.get('txns') ?? []) {
    const txn = new Map(stib.get('txn'));
    if (stib.get('hgi')) txn.set('gen', block.get('gen'));
    txn.set('gh', block.get('gh'));
    const bytes = Buffer.concat([ascii('TX'), encode(txn)]);
    if (base32(sha512_256(bytes)) !== txid) continue;

    must(block.get('gh').toString('base64') === GENESIS[network], 'another network');
    const sender = address(txn.get('snd'));
    must(txn.get('type') === 'pay' && !txn.has('amt') && !txn.has('close'), 'not a 0-ALGO payment');
    must(sender === signer && address(txn.get('rcv')) === signer, 'not a self-payment by the signer');
    const sig = stib.get('pqsig');
    must(sig && sig.get('sch').toString('latin1') === 'f1', 'not signed with Falcon-1024');
    must(falcon1024.verifyCompressed(sig.get('pk'), sig.get('sig'), bytes), 'the signature is wrong');
    const key = falconAddress('f1', sig.get('pk'));
    must(BigInt(key.salt) === (sig.get('slt') ?? 0n), 'not the canonical salt');
    must(key.address === (stib.has('sgnr') ? address(stib.get('sgnr')) : sender), 'signed with a key that does not control the account');

    const note = txn.get('note') ?? Buffer.alloc(0);
    must(note.length <= 1024 && note.subarray(0, 7).toString('latin1') === 'stele1:', 'not a Stele note');
    let body;
    try {
      body = decode(note.subarray(7));
    } catch (e) {
      throw new Invalid(e.message);
    }
    must(body instanceof Map && encode(body).equals(note.subarray(7)) && body.get('v') === 1n, 'the note is not canonical');
    return { note: body, round: Number(block.get('rnd')), time: new Date(Number(block.get('ts')) * 1000) };
  }
  return undefined;
}
const keysOf = (m) => [...m.keys()].sort().join();

export function chain({ network, algod, indexer }) {
  const urls = { algod: algod ?? `https://${network}-api.algonode.cloud`, indexer: indexer ?? `https://${network}-idx.algonode.cloud` };
  const read = async (txid, round, signer) => {
    const tx = readBlock(await get(`${urls.algod}/v2/blocks/${round}?format=msgpack`, 'application/msgpack'), txid, network, signer);
    must(tx, `transaction ${txid} is not in block ${round}`);
    return tx;
  };
  /** Notes by an address that start with these bytes. */
  const search = async (signer, prefix) => {
    const found = [];
    let next = '';
    do {
      const q = `tx-type=pay&note-prefix=${encodeURIComponent(prefix.toString('base64'))}${next && `&next=${encodeURIComponent(next)}`}`;
      const page = JSON.parse(await get(`${urls.indexer}/v2/accounts/${signer}/transactions?${q}`, 'application/json'));
      for (const t of page.transactions) if (t.sender === signer) found.push({ txid: t.id, round: t['confirmed-round'] });
      next = page.transactions.length ? page['next-token'] : undefined;
    } while (next);
    return found;
  };
  /** The earliest round after which the signer revoked its signatures. */
  const revokedAfter = async (signer) => {
    let after = Infinity;
    const prefix = Buffer.concat([ascii('stele1:'), Buffer.from([0x82, 0xac]), ascii('revoke_after')]);
    for (const { txid, round } of await search(signer, prefix)) {
      const { note } = await read(txid, round, signer);
      if (keysOf(note) === 'revoke_after,v') after = Math.min(after, Number(note.get('revoke_after')));
    }
    return after;
  };
  return { read, search, revokedAfter };
}

// --- The two kinds of proof ---
export async function verifyReceipt(file, r, net) {
  must(r.protocol === 'stele' && r.v === 1 && r.alg === 'sha512' && Object.hasOwn(GENESIS, r.network), 'not a Stele receipt');
  const c = net ?? chain(r);
  const h = sha512(file);
  must(h.toString('hex') === r.file.hash, 'the file is not the one in the receipt');
  const { note, round, time } = await c.read(r.txid, r.round, r.signer);
  must(['alg,n,root,v', 'alg,n,root,tag,v'].includes(keysOf(note)) && note.get('alg') === 'sha512', 'not an attestation');
  let node = sha512(ascii('stele-leaf'), Buffer.from(r.salt, 'hex'), h);
  let i = r.merkle.index;
  let width = Number(note.get('n'));
  must(Number.isInteger(i) && i >= 0 && i < width, 'the index is outside the batch');
  const path = [...r.merkle.path];
  for (; width > 1; i = Math.floor(i / 2), width = Math.ceil(width / 2)) {
    if (i % 2 === 0 && i + 1 >= width) continue; // moves up unpaired
    const step = path.shift();
    must(step && step.side === (i % 2 ? 'left' : 'right'), 'the path has the wrong shape');
    const sibling = Buffer.from(step.hash, 'hex');
    node = step.side === 'left' ? sha512(ascii('stele-node'), sibling, node) : sha512(ascii('stele-node'), node, sibling);
  }
  must(path.length === 0, 'the path is too long');
  must(node.equals(note.get('root')), 'the root is not the one on-chain');
  return { signer: r.signer, round, time, revoked: round > (await c.revokedAfter(r.signer)) };
}

export async function verifyLog(file, l, net) {
  must(l['stele-log'] === 1 && l.alg === 'sha512' && Object.hasOwn(GENESIS, l.network) && l.anchors.length > 0, 'not a Stele log file');
  const c = net ?? chain(l);
  const id = Buffer.from(l.id, 'hex');
  const after = await c.revokedAfter(l.signer);
  let root = Buffer.alloc(64);
  let last = { round: 0, size: 0 };
  let revoked = false;
  for (const [i, a] of l.anchors.entries()) {
    must(a.seq === i + 1 && a.size >= last.size && a.size <= file.length, `anchor ${i + 1} does not fit the file`);
    const h = sha512(file.subarray(0, a.size));
    must(h.toString('hex') === a.hash, `what anchor ${a.seq} signed has changed`);
    root = sha512(ascii('stele-log'), id, Buffer.from(a.salt, 'hex'), root, u64(a.seq), u64(a.size), h);
    const { note, round } = await c.read(a.txid, a.round, l.signer);
    must(keysOf(note) === 'alg,log,root,seq,v' && note.get('log').equals(id) && note.get('seq') === BigInt(a.seq) && note.get('root').equals(root), `anchor ${a.seq} is not the one on-chain`);
    must(round >= last.round, `anchor ${a.seq} is older than the one before`);
    revoked ||= round > after;
    last = { round, size: a.size };
  }
  const prefix = Buffer.concat([ascii('stele1:'), Buffer.from([0x85, 0xa3]), ascii('alg'), Buffer.from([0xa6]), ascii('sha512'), Buffer.from([0xa3]), ascii('log'), Buffer.from([0xc4, 32]), id]);
  const known = new Set(l.anchors.map((a) => a.txid));
  for (const { txid, round } of await c.search(l.signer, prefix)) {
    if (known.has(txid) || round > after) continue;
    const { note } = await c.read(txid, round, l.signer);
    throw new Invalid(`anchor ${note.get('seq')} on-chain (${txid}) is not in this log file`);
  }
  return { signer: l.signer, round: last.round, anchors: l.anchors.length, revoked };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, proof = [`${file}.stele.json`, `${file}.stele-log.json`].find(existsSync)] = process.argv.slice(2);
  if (!file || !proof) {
    console.error('usage: node test-vectors/verify.mjs <file> [receipt or log file]');
    process.exit(2);
  }
  const p = JSON.parse(readFileSync(proof, 'utf8'));
  const c = chain({ network: p.network, algod: process.env.ALGOD, indexer: process.env.INDEXER });
  try {
    const r = await ('stele-log' in p ? verifyLog : verifyReceipt)(readFileSync(file), p, c);
    console.log(r.revoked ? 'REVOKED' : 'VALID', r);
    process.exitCode = r.revoked ? 4 : 0;
  } catch (e) {
    console.log(e instanceof Invalid ? `INVALID: ${e.message}` : `could not check: ${e.message}`);
    process.exitCode = e instanceof Invalid ? 1 : 2;
  }
}
