import { falcon1024 } from '@algorandfoundation/falcon-wasm';
import algosdk from 'algosdk';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { decodeNote, prepareAttestation, utf8 } from '@stele/core';
import { CliError, ensureNetwork } from '../src/chain.js';
import { DEFAULT_ENDPOINTS } from '@stele/core';
import { forNetwork, resolveConfig } from '../src/config.js';
import { createKeyFile, inspectKeyFile, loadAccount } from '../src/keystore.js';

const dir = mkdtempSync(join(tmpdir(), 'stele-cli-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('config', () => {
  it('defaults to AlgoNode Testnet', () => {
    const c = resolveConfig({}, {});
    expect(c.network).toBe('testnet');
    expect(c.algodUrls).toEqual(DEFAULT_ENDPOINTS.testnet.algod);
    expect(c.indexerUrls).toEqual(DEFAULT_ENDPOINTS.testnet.indexer);
    expect(c.keyFile).toBe('.stele/testnet-key.json');
  });
  it('--network mainnet switches default endpoints and key file; explicit values are kept', () => {
    const m = resolveConfig({ network: 'mainnet' }, {});
    expect(m).toMatchObject({ network: 'mainnet', keyFile: '.stele/mainnet-key.json', algodUrls: DEFAULT_ENDPOINTS.mainnet.algod });
    expect(resolveConfig({}, { STELE_NETWORK: 'MainNet' }).network).toBe('mainnet');
    expect(() => resolveConfig({ network: 'betanet' }, {})).toThrow(/testnet.*mainnet/);
    // verify follows the receipt's network unless one was chosen
    const auto = forNetwork(resolveConfig({ indexer: ['http://mine'] }, {}), 'mainnet');
    expect(auto).toMatchObject({ network: 'mainnet', algodUrls: DEFAULT_ENDPOINTS.mainnet.algod, indexerUrls: ['http://mine'] });
    expect(() => forNetwork(resolveConfig({ network: 'testnet' }, {}), 'mainnet')).toThrow(/receipt is for mainnet/);
  });
  it('flags beat env, env beats defaults; indexers can be several', () => {
    const env = { STELE_ALGOD_URL: 'http://env/', STELE_INDEXER_URL: 'http://i1, http://i2/', STELE_ALGOD_TOKEN: 't' };
    expect(resolveConfig({}, env)).toMatchObject({ algodUrls: ['http://env'], algodToken: 't', indexerUrls: ['http://i1', 'http://i2'] });
    expect(resolveConfig({ algod: ['http://flag', 'http://flag2/'], indexer: ['http://x'] }, env)).toMatchObject({
      algodUrls: ['http://flag', 'http://flag2'],
      indexerUrls: ['http://x'],
    });
  });
});

describe('Testnet guard', () => {
  const fakeAlgod = (genesisID: string, hashB64: string) =>
    ({
      getTransactionParams: () => ({
        do: async () => ({ genesisID, genesisHash: new Uint8Array(Buffer.from(hashB64, 'base64')) }),
      }),
    }) as unknown as algosdk.Algodv2;

  it('accepts Testnet', async () => {
    await expect(ensureNetwork(fakeAlgod('testnet-v1.0', 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI='), 'x', 'testnet')).resolves.toBeUndefined();
  });
  it('refuses Mainnet and anything else', async () => {
    await expect(ensureNetwork(fakeAlgod('mainnet-v1.0', 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='), 'x', 'testnet')).rejects.toThrow(/not Algorand Testnet/);
    // right id, wrong hash (e.g. a private network pretending to be Testnet)
    await expect(ensureNetwork(fakeAlgod('testnet-v1.0', Buffer.alloc(32).toString('base64')), 'x', 'testnet')).rejects.toThrow(CliError);
  });
});

describe('key file (encrypted)', () => {
  const path = join(dir, 'nested', 'key.json');
  const PASS = 'correct horse battery staple';

  it('creates an encrypted Falcon-1024 account and reloads the same one', () => {
    const address = createKeyFile(path, PASS);
    expect(address).toMatch(/^[A-Z2-7]{58}$/);
    const acct = loadAccount(path, PASS);
    expect(acct.address).toBe(address);
    expect(acct.publicKey.length).toBe(1793);
    // the account object exposes no secret material
    expect(Object.keys(acct).sort()).toEqual(['address', 'publicKey', 'sign']);
  });

  it('stores no plaintext secret', () => {
    const text = readFileSync(path, 'utf8');
    const body = JSON.parse(text);
    expect(body['stele-key']).toBe(2);
    expect(body.mnemonic).toBeUndefined();
    expect(body.kdf).toMatchObject({ name: 'scrypt', N: 131072, r: 8, p: 1 });
    expect(body.cipher.name).toBe('aes-256-gcm');
    // no run of 25 lowercase words anywhere in the file
    expect(text).not.toMatch(/([a-z]+ ){24}[a-z]+/);
  });

  it('refuses a wrong passphrase and short new passphrases', () => {
    expect(() => loadAccount(path, 'wrong passphrase!!')).toThrow(/wrong passphrase/);
    expect(() => createKeyFile(join(dir, 'short.json'), 'too short')).toThrow(/at least 12/);
  });

  it('detects tampering with the header or the ciphertext', () => {
    const body = JSON.parse(readFileSync(path, 'utf8'));
    const write = (o: object) => {
      const p = join(dir, `bad-${Math.random()}.json`);
      writeFileSync(p, JSON.stringify(o));
      return p;
    };
    // address swapped for another valid-looking one: AAD check fails
    expect(() => loadAccount(write({ ...body, address: 'A'.repeat(58) }), PASS)).toThrow(/wrong passphrase|modified/);
    const flipped = body.ciphertext.slice(0, -2) + (body.ciphertext.endsWith('00') ? '01' : '00');
    expect(() => loadAccount(write({ ...body, ciphertext: flipped }), PASS)).toThrow(/modified/);
    // weakened KDF parameters are refused before trying them
    expect(() => loadAccount(write({ ...body, kdf: { ...body.kdf, N: 1024 } }), PASS)).toThrow(/allowed range/);
    // switching the network field breaks the authenticated header
    expect(() => loadAccount(write({ ...body, network: 'mainnet' }), PASS)).toThrow(/wrong passphrase|modified/);
    expect(() => loadAccount(write({ ...body, network: 'betanet' }), PASS)).toThrow(/unknown network/);
    expect(() => loadAccount(write({ hello: 1 }), PASS)).toThrow(/not a Stele/);
  });

  it('never overwrites an existing key file', () => {
    const before = readFileSync(path, 'utf8');
    expect(() => createKeyFile(path, PASS)).toThrow(/refusing to overwrite/);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('refuses old plaintext (v1) key files instead of adopting them', () => {
    const mnemonic = algosdk.secretKeyToMnemonic(algosdk.generateAccount().sk);
    const v1 = join(dir, 'legacy.json');
    writeFileSync(v1, JSON.stringify({ 'stele-key': 1, network: 'testnet', scheme: 'falcon1024', address: 'A'.repeat(58), mnemonic }));
    expect(inspectKeyFile(v1).version).toBe(1);
    expect(() => loadAccount(v1, PASS)).toThrow(/stele keygen/);
    expect(existsSync(v1 + '.encrypting')).toBe(false);
  });

  it('never quotes key file contents in errors', () => {
    const words = algosdk.secretKeyToMnemonic(algosdk.generateAccount().sk);
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, `{"stele-key": 1, "mnemonic": ${words}}`); // invalid JSON containing the words
    let message = '';
    try {
      inspectKeyFile(broken);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/not valid JSON/);
    // no run of the secret words (single words can occur by chance, e.g. "broken" in the path)
    expect(message).not.toContain(words.split(' ').slice(0, 2).join(' '));
    expect(message).not.toContain('nemonic');
  });

  it('refuses scrypt parameters outside the allowed range and malformed hex', () => {
    const body = JSON.parse(readFileSync(path, 'utf8'));
    const write = (o: object) => {
      const p = join(dir, `bounds-${Math.random()}.json`);
      writeFileSync(p, JSON.stringify(o));
      return p;
    };
    expect(() => loadAccount(write({ ...body, kdf: { ...body.kdf, p: 1000 } }), PASS)).toThrow(/allowed range/);
    expect(() => loadAccount(write({ ...body, kdf: { ...body.kdf, N: 2 ** 22 } }), PASS)).toThrow(/allowed range/);
    expect(() => loadAccount(write({ ...body, tag: body.tag.slice(0, 8) }), PASS)).toThrow(/malformed/);
    expect(() => loadAccount(write({ ...body, cipher: { ...body.cipher, iv: 'zz' + body.cipher.iv.slice(2) } }), PASS)).toThrow(/malformed/);
  });

  it('produces a valid Falcon-signed self-payment carrying the Stele note (offline)', async () => {
    const acct = loadAccount(path, PASS);
    const prepared = prepareAttestation([{ name: 'x.txt', bytes: utf8('x') }]);
    const signer = algosdk.addressWithSignersFromRawFalcon1024Signer({
      falcon1024PublicKey: acct.publicKey,
      falcon1024Signer: acct.sign,
    });
    const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: acct.address,
      receiver: acct.address,
      amount: 0,
      note: prepared.note,
      suggestedParams: {
        fee: 3000,
        flatFee: true,
        minFee: 1000,
        firstValid: 1,
        lastValid: 1000,
        genesisID: 'testnet-v1.0',
        genesisHash: algosdk.base64ToBytes('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI='),
      },
    });
    const [blob] = await signer.txnSigner([txn], [0]);
    const stxn = algosdk.decodeMsgpack(blob!, algosdk.SignedTransaction);
    expect(stxn.sig).toBeUndefined();
    expect(stxn.pqsig).toBeDefined();
    expect(new TextDecoder().decode(stxn.pqsig!.sch)).toBe('f1');
    expect(algosdk.addressFromPQSig(stxn.pqsig!).toString()).toBe(acct.address);
    expect(falcon1024.verifyCompressed(acct.publicKey, stxn.pqsig!.sig, txn.bytesToSign())).toBe(true);
    expect(decodeNote(stxn.txn.note)).toMatchObject({ kind: 'attestation', n: 1 });
  });
});

describe('passphrase input', () => {
  it('uses STELE_PASSPHRASE when set, and still enforces the minimum for new ones', async () => {
    const { newPassphrase, passphraseToUnlock } = await import('../src/prompt.js');
    await expect(passphraseToUnlock({ STELE_PASSPHRASE: 'x' })).resolves.toBe('x');
    await expect(newPassphrase({ STELE_PASSPHRASE: 'long enough passphrase' })).resolves.toBe('long enough passphrase');
    await expect(newPassphrase({ STELE_PASSPHRASE: 'short' })).rejects.toThrow(/at least 12/);
  });
  it('refuses to read a passphrase from a non-terminal stdin', async () => {
    const { passphraseToUnlock } = await import('../src/prompt.js');
    if (process.stdin.isTTY) return; // only meaningful under a test runner without a TTY
    await expect(passphraseToUnlock({})).rejects.toThrow(/run in a terminal/);
  });
});
