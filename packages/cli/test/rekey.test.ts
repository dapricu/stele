import algosdk from 'algosdk';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  NETWORKS,
  buildReceipts,
  normalizeIndexerTransaction,
  prepareAttestation,
  utf8,
  verifyAttestation,
} from '@stele/core';
import { checkSigningAuthority } from '../src/authority.js';
import { CliError } from '../src/chain.js';
import { resolveConfig } from '../src/config.js';
import { createKeyFile, loadAccount } from '../src/keystore.js';

const dir = mkdtempSync(join(tmpdir(), 'stele-rekey-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const FALCON = 'F'.repeat(58);
const OLD_ED25519 = 'E'.repeat(58);
const OTHER = 'O'.repeat(58);

describe('checkSigningAuthority: only Falcon-1024 may authorise', () => {
  it('allows a native Falcon account that is not rekeyed', () => {
    expect(checkSigningAuthority(FALCON, FALCON, undefined)).toBe('native');
  });
  it('allows an account rekeyed to the Falcon key', () => {
    expect(checkSigningAuthority(OLD_ED25519, FALCON, FALCON)).toBe('rekeyed');
  });
  it('refuses an account still controlled by its own (non-PQ) key', () => {
    expect(() => checkSigningAuthority(OLD_ED25519, FALCON, undefined)).toThrow(/controlled by its own key/);
  });
  it('refuses an account rekeyed to some other key', () => {
    expect(() => checkSigningAuthority(OLD_ED25519, FALCON, OTHER)).toThrow(/authorised by O/);
  });
  it('refuses a Falcon account that was rekeyed away', () => {
    expect(() => checkSigningAuthority(FALCON, FALCON, OTHER)).toThrow(CliError);
    expect(() => checkSigningAuthority(FALCON, FALCON, OTHER)).toThrow(/can no longer sign/);
  });
});

describe('config', () => {
  it('reads --account, then STELE_ACCOUNT', () => {
    expect(resolveConfig({}, {}).account).toBeUndefined();
    expect(resolveConfig({}, { STELE_ACCOUNT: ` ${OTHER} ` }).account).toBe(OTHER);
    expect(resolveConfig({ account: OLD_ED25519 }, { STELE_ACCOUNT: OTHER }).account).toBe(OLD_ED25519);
  });
});

describe('signing for a rekeyed account (offline)', () => {
  it('signs as the old address with the Falcon key, and verify accepts it', async () => {
    const path = join(dir, 'key.json');
    createKeyFile(path, 'a long test passphrase');
    const key = loadAccount(path, 'a long test passphrase');
    const oldAccount = algosdk.generateAccount().addr.toString(); // an Ed25519 address

    const signer = algosdk.addressWithSignersFromRawFalcon1024Signer(
      { falcon1024PublicKey: key.publicKey, falcon1024Signer: key.sign },
      algosdk.Address.fromString(oldAccount),
    );
    const prepared = prepareAttestation([{ name: 'r.txt', bytes: utf8('rekeyed') }]);
    const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: oldAccount,
      receiver: oldAccount,
      amount: 0,
      note: prepared.note,
      suggestedParams: {
        fee: 3000, flatFee: true, minFee: 1000, firstValid: 1, lastValid: 1000,
        genesisID: NETWORKS.testnet.genesisId,
        genesisHash: algosdk.base64ToBytes(NETWORKS.testnet.genesisHash),
      },
    });
    const [blob] = await signer.txnSigner([txn], [0]);
    const stxn = algosdk.decodeMsgpack(blob!, algosdk.SignedTransaction);

    // Falcon signature, no Ed25519 one; "sgnr" names the Falcon authoriser.
    expect(stxn.sig).toBeUndefined();
    expect(stxn.pqsig).toBeDefined();
    expect(stxn.sgnr?.toString()).toBe(key.address);
    expect(stxn.txn.sender.toString()).toBe(oldAccount);

    // What an indexer would return for it, then the protocol verification.
    const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
    const indexed = normalizeIndexerTransaction({
      transaction: {
        id: txn.txID(),
        'genesis-hash': NETWORKS.testnet.genesisHash,
        'tx-type': 'pay',
        sender: oldAccount,
        'auth-addr': key.address,
        'payment-transaction': { amount: 0, receiver: oldAccount },
        note: b64(prepared.note),
        'confirmed-round': 77,
        signature: {
          pqsig: {
            'public-key': b64(stxn.pqsig!.pk),
            scheme: 'f1',
            signature: b64(stxn.pqsig!.sig),
            ...(stxn.pqsig!.slt ? { salt: stxn.pqsig!.slt } : {}),
          },
        },
      },
    });
    const receipt = buildReceipts(prepared, { network: 'testnet', txid: txn.txID(), round: 77, signer: oldAccount })[0]!;
    const result = verifyAttestation(utf8('rekeyed'), receipt, indexed);
    expect(result).toMatchObject({ valid: true, signer: oldAccount, authorizer: key.address, round: 77 });
  });
});
