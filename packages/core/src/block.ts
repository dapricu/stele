import { falcon1024 } from '@algorandfoundation/falcon-wasm';
import algosdk from 'algosdk';
import { concatBytes } from './bytes.js';
import type { ChainSignature, ChainTransaction } from './verify.js';
import { FALCON_1024_SCHEME_ID } from './verify.js';

/**
 * Find a transaction in a raw Algorand block and check it locally.
 *
 * Input: the body of `GET /v2/blocks/{round}?format=msgpack` from any algod.
 * Nothing in the result is taken on trust from an indexer:
 * - the txid is recomputed from the transaction's canonical bytes, so the
 *   transaction is exactly the one the receipt names;
 * - a Falcon-1024 signature is verified here, over the exact bytes the
 *   network signs ("TX" ‖ msgpack(txn));
 * - round and timestamp come from the block header.
 *
 * What is still trusted: that the node serves the real block. Fetch the same
 * block from several independent nodes and compare `evidence` to reduce that.
 */
export interface BlockLookup {
  tx: ChainTransaction;
  /**
   * Canonical bytes of the block header and the signed transaction. Two nodes
   * serving the same block produce identical evidence.
   */
  evidence: Uint8Array;
}

export function findTransactionInBlock(blockMsgpack: Uint8Array, txid: string): BlockLookup | undefined {
  let res: algosdk.modelsv2.BlockResponse;
  try {
    res = algosdk.decodeMsgpack(blockMsgpack, algosdk.modelsv2.BlockResponse);
  } catch (e) {
    throw new Error(`not a valid msgpack block: ${(e as Error).message}`);
  }
  const { header, payset } = res.block;

  for (const stib of payset) {
    const stxn = stib.signedTxn.signedTxn;
    // Blocks strip the genesis fields from each transaction; put them back
    // before hashing so the txid matches the one the sender computed.
    const data = stxn.txn.toEncodingData();
    if (stib.hasGenesisID) data.set('gen', header.genesisID);
    data.set('gh', header.genesisHash);
    const txn = algosdk.Transaction.fromEncodingData(data);
    if (txn.txID() !== txid) continue;

    const tx: ChainTransaction = {
      id: txid,
      genesisId: header.genesisID,
      genesisHash: algosdk.bytesToBase64(header.genesisHash),
      type: txn.type,
      sender: txn.sender.toString(),
      ...(txn.payment
        ? {
            receiver: txn.payment.receiver.toString(),
            amount: BigInt(txn.payment.amount),
            ...(txn.payment.closeRemainderTo ? { closeRemainderTo: txn.payment.closeRemainderTo.toString() } : {}),
          }
        : {}),
      ...(stxn.sgnr ? { authAddr: stxn.sgnr.toString() } : {}),
      note: txn.note,
      confirmedRound: Number(header.round),
      roundTime: Number(header.timestamp),
      signature: classifySignature(stxn, txn),
    };
    const evidence = concatBytes(algosdk.encodeMsgpack(header), algosdk.encodeMsgpack(stib.signedTxn));
    return { tx, evidence };
  }
  return undefined;
}

function classifySignature(stxn: algosdk.SignedTransaction, txn: algosdk.Transaction): ChainSignature {
  if (stxn.pqsig) {
    const scheme = new TextDecoder().decode(stxn.pqsig.sch);
    let verified = false;
    if (scheme === FALCON_1024_SCHEME_ID) {
      try {
        verified = falcon1024.verifyCompressed(stxn.pqsig.pk, stxn.pqsig.sig, txn.bytesToSign());
      } catch {
        verified = false;
      }
    }
    return { kind: 'pq', scheme, publicKey: stxn.pqsig.pk, salt: stxn.pqsig.slt, verified };
  }
  if (stxn.sig) return { kind: 'ed25519' };
  if (stxn.msig) return { kind: 'multisig' };
  if (stxn.lsig) return { kind: 'logicsig' };
  return { kind: 'none' };
}
