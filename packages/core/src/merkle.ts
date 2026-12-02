import { bytesEqual } from './bytes.js';
import { HASH_LENGTH, nodeHash } from './hash.js';

/**
 * Stele Merkle tree (README: Protocol > Fingerprints and Merkle tree).
 *
 * - Leaves keep the order they were given in.
 * - Inner node = SHA-512("stele-node" || left || right).
 * - On a level with an odd number of nodes, the last node is promoted
 *   unchanged to the next level (no duplication).
 * - With one leaf, root = leaf.
 *
 * v0.1 only signs single files, but the tree is general so v0.2 batches
 * drop in without changing the format.
 */

/**
 * One step of a Merkle path. `side` is the side the *sibling* sits on:
 * - "left":  parent = node(sibling, current)
 * - "right": parent = node(current, sibling)
 * Promoted (unpaired) levels contribute no step.
 */
export interface MerkleStep {
  side: 'left' | 'right';
  hash: Uint8Array;
}

export class MerkleTree {
  /** levels[0] = leaves, last level = [root]. */
  readonly levels: readonly (readonly Uint8Array[])[];

  constructor(leaves: readonly Uint8Array[]) {
    if (leaves.length === 0) throw new Error('a Merkle tree needs at least one leaf');
    for (const l of leaves) {
      if (l.length !== HASH_LENGTH) throw new Error(`leaves must be ${HASH_LENGTH} bytes`);
    }
    const levels: Uint8Array[][] = [[...leaves]];
    let level = levels[0]!;
    while (level.length > 1) {
      const next: Uint8Array[] = [];
      for (let i = 0; i + 1 < level.length; i += 2) next.push(nodeHash(level[i]!, level[i + 1]!));
      if (level.length % 2 === 1) next.push(level[level.length - 1]!);
      levels.push(next);
      level = next;
    }
    this.levels = levels;
  }

  get size(): number {
    return this.levels[0]!.length;
  }

  get root(): Uint8Array {
    return this.levels[this.levels.length - 1]![0]!;
  }

  /** Merkle path from leaf `index` to the root. */
  proof(index: number): MerkleStep[] {
    if (!Number.isInteger(index) || index < 0 || index >= this.size) {
      throw new Error(`leaf index ${index} out of range`);
    }
    const path: MerkleStep[] = [];
    let i = index;
    for (let d = 0; d < this.levels.length - 1; d++) {
      const level = this.levels[d]!;
      const sibling = i ^ 1;
      if (sibling < level.length) {
        path.push({ side: i % 2 === 0 ? 'right' : 'left', hash: level[sibling]! });
      }
      i = Math.floor(i / 2);
    }
    return path;
  }
}

/** Fold a Merkle path onto a leaf and return the resulting root. */
export function rootFromPath(leaf: Uint8Array, path: readonly MerkleStep[]): Uint8Array {
  let acc = leaf;
  for (const step of path) {
    acc = step.side === 'left' ? nodeHash(step.hash, acc) : nodeHash(acc, step.hash);
  }
  return acc;
}

/**
 * The sides a valid path must have for leaf `index` in a tree of `n` leaves.
 * Lets a verifier reject a path whose shape does not match the claimed
 * position, so each (index, n) has exactly one valid path shape.
 */
export function expectedSides(index: number, n: number): ('left' | 'right')[] {
  if (!Number.isInteger(n) || n < 1) throw new Error('n must be an integer >= 1');
  if (!Number.isInteger(index) || index < 0 || index >= n) throw new Error('index out of range');
  const sides: ('left' | 'right')[] = [];
  let i = index;
  let width = n;
  while (width > 1) {
    const sibling = i ^ 1;
    if (sibling < width) sides.push(i % 2 === 0 ? 'right' : 'left');
    i = Math.floor(i / 2);
    width = Math.ceil(width / 2);
  }
  return sides;
}

/** Check a path for leaf `index` of `n` against an expected root. */
export function verifyPath(
  leaf: Uint8Array,
  path: readonly MerkleStep[],
  index: number,
  n: number,
  root: Uint8Array,
): boolean {
  let sides: ('left' | 'right')[];
  try {
    sides = expectedSides(index, n);
  } catch {
    return false;
  }
  if (sides.length !== path.length) return false;
  for (let k = 0; k < sides.length; k++) if (sides[k] !== path[k]!.side) return false;
  return bytesEqual(rootFromPath(leaf, path), root);
}
