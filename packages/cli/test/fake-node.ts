import { decode, encode } from '@msgpack/msgpack';
import algosdk from 'algosdk';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NETWORKS } from '@stele/core';
import { run, type Io } from '../src/cli.js';
import { makeStyle } from '../src/ui.js';

/**
 * A tiny Algorand for end-to-end tests: a local HTTP server that plays algod
 * and indexer. It accepts signed transactions, puts each in a block of its
 * own and serves it back raw, so signatures and txids are checked for real.
 */
interface Tx {
  txid: string;
  round: number;
  sender: string;
  note: Uint8Array;
  block: Uint8Array;
  /** Not shown by the indexer (it lags behind). */
  hidden: boolean;
}

export class FakeNode {
  constructor(readonly network: 'testnet' | 'mainnet' = 'testnet') {}
  url = '';
  round = 1000;
  /** Block time of the next transaction, in seconds; moves on one day by itself. */
  time = 1_790_000_000;
  /** What happens to the next transaction: "late" is confirmed, but only after the client gave up; "lost" never is; "cut" is, but the connection drops before the node answers. */
  next: 'ok' | 'reject' | 'late' | 'lost' | 'cut' = 'ok';
  /** The indexer: as it should be, stuck at an old round, or not an indexer at all. */
  indexer: 'ok' | 'stuck' | 'wrong' = 'ok';
  hideNext = false;
  /** Called whenever the indexer is asked, e.g. to change a file halfway through a check. */
  onSearch?: () => void;
  readonly txs: Tx[] = [];
  private readonly unconfirmed = new Set<string>();
  private server!: Server;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => this.answer(req.method!, new URL(req.url!, 'http://x'), new Uint8Array(Buffer.concat(chunks)), res));
    });
    await new Promise<void>((ok) => this.server.listen(0, '127.0.0.1', ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): void {
    this.server.close();
  }

  private answer(method: string, url: URL, body: Uint8Array, res: import('node:http').ServerResponse): void {
    const path = url.pathname;
    const json = (o: object, code = 200) => void res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(o));
    const msgpack = (b: Uint8Array) => void res.writeHead(200, { 'content-type': 'application/msgpack' }).end(b);
    if (path === '/v2/transactions/params') {
      return json({ 'consensus-version': 'x', fee: 0, 'genesis-hash': NETWORKS[this.network].genesisHash, 'genesis-id': NETWORKS[this.network].genesisId, 'last-round': this.round, 'min-fee': 1000 });
    }
    if (path === '/v2/transactions/simulate') {
      return msgpack(encode({ 'last-round': this.round, version: 2, 'txn-groups': [{ 'group-usage': 3_000_000, 'txn-results': [] }] }));
    }
    if (path === '/v2/transactions' && method === 'POST') {
      const cut = this.next === 'cut';
      this.submit(body, json, cut);
      if (cut) res.destroy();
      return;
    }
    const pending = /^\/v2\/transactions\/pending\/(\w+)$/.exec(path);
    if (pending) {
      const t = this.unconfirmed.has(pending[1]!) ? undefined : this.txs.find((x) => x.txid === pending[1]);
      const some = t ?? this.txs[0];
      const txn = some ? (decode(some.block) as any).block.txns[0].txn : {};
      return msgpack(encode({ ...(t ? { 'confirmed-round': t.round } : {}), 'pool-error': '', txn: { txn } }));
    }
    const block = /^\/v2\/blocks\/(\d+)$/.exec(path);
    if (block) {
      const found = this.txs.find((x) => x.round === Number(block[1]));
      return found ? msgpack(found.block) : json({ message: 'no such block' }, 404);
    }
    const after = /^\/v2\/status\/wait-for-block-after\/(\d+)$/.exec(path);
    if (path === '/v2/status' || after) {
      return json({
        'last-round': after ? Number(after[1]) + 1 : this.round,
        'catchup-time': 0, 'last-version': '', 'next-version': '', 'next-version-round': 0, 'next-version-supported': true,
        'stopped-at-unsupported-round': false, 'time-since-last-round': 0,
      });
    }
    const history = /^\/v2\/accounts\/(\w+)\/transactions$/.exec(path);
    if (history) {
      this.onSearch?.();
      if (this.indexer === 'wrong') return json({ message: 'Not Found' }, 404);
      if (this.indexer === 'stuck') return json({ 'current-round': 900, transactions: [] });
      const prefix = new Uint8Array(Buffer.from(url.searchParams.get('note-prefix') ?? '', 'base64'));
      const hits = this.txs.filter((t) => !t.hidden && t.sender === history[1] && prefix.every((b, i) => t.note[i] === b));
      return json({ 'current-round': this.round, transactions: hits.map((t) => ({ id: t.txid, sender: t.sender, 'confirmed-round': t.round })) });
    }
    const one = /^\/v2\/transactions\/(\w+)$/.exec(path);
    const known = one && this.txs.find((t) => !t.hidden && t.txid === one[1]);
    if (known) {
      return json({ transaction: { id: known.txid, 'confirmed-round': known.round, 'genesis-hash': NETWORKS[this.network].genesisHash, 'tx-type': 'pay', sender: known.sender, signature: {} } });
    }
    const acct = /^\/v2\/accounts\/(\w+)$/.exec(path);
    if (acct) {
      return json({
        address: acct[1], amount: 5_000_000, 'min-balance': 100_000, 'amount-without-pending-rewards': 5_000_000, 'pending-rewards': 0, rewards: 0,
        round: this.round, status: 'Offline', 'total-apps-opted-in': 0, 'total-assets-opted-in': 0, 'total-created-apps': 0, 'total-created-assets': 0,
      });
    }
    return json({ message: `not in the fake: ${path}` }, 404);
  }

  private submit(blob: Uint8Array, json: (o: object, code?: number) => void, cut: boolean): void {
    const what = this.next;
    this.next = 'ok';
    if (what === 'reject') return json({ message: 'rejected by the test' }, 400);
    const txn = algosdk.decodeSignedTransaction(blob).txn;
    const txid = txn.txID();
    if (what === 'late' || what === 'lost') this.unconfirmed.add(txid);
    if (what !== 'lost') {
      const round = ++this.round;
      const stib = decode(blob, { useBigInt64: true }) as Record<string, any>;
      delete stib.txn.gen;
      delete stib.txn.gh;
      stib.hgi = true;
      const block = encode(
        { block: { gen: NETWORKS[this.network].genesisId, gh: algosdk.base64ToBytes(NETWORKS[this.network].genesisHash), rnd: BigInt(round), ts: BigInt(this.time), txns: [stib] } },
        { sortKeys: true, useBigInt64: true },
      );
      this.time += 86_400;
      this.txs.push({ txid, round, sender: txn.sender.toString(), note: txn.note, block, hidden: this.hideNext });
      this.hideNext = false;
    }
    if (!cut) json({ txId: txid });
  }

  /** Run the CLI against this node. Commands that sign use `key`. */
  async stele(key: string, ...argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: Io = { out: (l) => stdout.push(l), err: (l) => stderr.push(l), style: makeStyle(false), errStyle: makeStyle(false), env: {} };
    const signs = ['sign', 'log', 'revoke', 'link'].includes(argv[0]!);
    const code = await run([...argv, '--algod', this.url, ...(['revoke', 'link'].includes(argv[0]!) ? [] : ['--indexer', this.url]), ...(signs ? ['--key', key] : []), ...(signs && this.network === 'testnet' && !argv.includes('--network') ? ['--network', 'testnet'] : [])], io);
    return { code, out: stdout.join('\n'), err: stderr.join('\n') };
  }
}
