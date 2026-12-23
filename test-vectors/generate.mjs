// Regenerates test-vectors/vectors.json.
//
// Deliberately independent of @stele/core: it uses node:crypto for SHA-512
// and writes msgpack bytes by hand, so the unit tests compare two separate
// implementations of the protocol (README.md, "Protocol") against each other.
//
// Usage: node test-vectors/generate.mjs
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const sha512 = (...parts) => {
  const h = createHash('sha512');
  for (const p of parts) h.update(p);
  return h.digest();
};
const hex = (b) => Buffer.from(b).toString('hex');
const file = (name) => readFileSync(join(here, 'files', name));

// Fixed salts (never reuse these for real signing).
const SALTS = [
  Buffer.from(Array.from({ length: 32 }, (_, i) => i)), // 00 01 .. 1f
  Buffer.alloc(32, 0xff),
  createHash('sha256').update('stele test vector salt 2').digest(),
  createHash('sha256').update('stele test vector salt 3').digest(),
  createHash('sha256').update('stele test vector salt 4').digest(),
];

const leaf = (salt, h) => sha512(Buffer.from('stele-leaf'), salt, h);
const node = (l, r) => sha512(Buffer.from('stele-node'), l, r);

function tree(leaves) {
  const levels = [leaves];
  while (levels.at(-1).length > 1) {
    const cur = levels.at(-1);
    const next = [];
    for (let i = 0; i < cur.length; i += 2) next.push(i + 1 < cur.length ? node(cur[i], cur[i + 1]) : cur[i]);
    levels.push(next);
  }
  return levels;
}
function proof(levels, index) {
  const path = [];
  for (let d = 0, i = index; d < levels.length - 1; d++, i >>= 1) {
    const sib = i % 2 === 0 ? i + 1 : i - 1;
    if (sib < levels[d].length) path.push({ side: i % 2 === 0 ? 'right' : 'left', hash: hex(levels[d][sib]) });
  }
  return path;
}

// --- minimal canonical msgpack writer (only the types Stele uses) ---
const mpStr = (s) => {
  const b = Buffer.from(s, 'utf8');
  if (b.length < 32) return Buffer.concat([Buffer.from([0xa0 | b.length]), b]);
  if (b.length < 256) return Buffer.concat([Buffer.from([0xd9, b.length]), b]);
  throw new Error('string too long');
};
const mpBin = (b) => {
  if (b.length >= 256) throw new Error('bin too long');
  return Buffer.concat([Buffer.from([0xc4, b.length]), b]);
};
const mpUint = (n) => {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x100) return Buffer.from([0xcc, n]);
  if (n < 0x10000) return Buffer.from([0xcd, n >> 8, n & 255]);
  if (n < 2 ** 32) { const b = Buffer.alloc(5); b[0] = 0xce; b.writeUInt32BE(n, 1); return b; }
  throw new Error('int too large for this writer');
};
const mpMap = (entries) => {
  // keys sorted bytewise (canonical, like Algorand's own encoding)
  entries.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return Buffer.concat([Buffer.from([0x80 | entries.length]), ...entries.flatMap(([k, v]) => [mpStr(k), v])]);
};
const PREFIX = Buffer.from('stele1:');
function attestationNote(root, n, tag) {
  const e = [['v', mpUint(1)], ['alg', mpStr('sha512')], ['root', mpBin(root)], ['n', mpUint(n)]];
  if (tag !== undefined) e.push(['tag', mpStr(tag)]);
  return Buffer.concat([PREFIX, mpMap(e)]);
}
const revocationNote = (round) => Buffer.concat([PREFIX, mpMap([['v', mpUint(1)], ['revoke_after', mpUint(round)]])]);
const identityNote = (action, id) => Buffer.concat([PREFIX, mpMap([['v', mpUint(1)], [action, mpStr(id)]])]);

// --- single-file vectors (v0.1) ---
const singles = [
  { file: 'hello.txt', salt: SALTS[0] },
  { file: 'hello.txt', salt: SALTS[1] }, // same file, different salt -> different leaf
  { file: 'empty.bin', salt: SALTS[0] },
  { file: 'pattern.bin', salt: SALTS[2], tag: 'paper' },
  { file: 'unicode.txt', salt: SALTS[3], tag: 'exactly-32-bytes-long-tag-abcdef' }, // 32-byte tag -> str8
].map(({ file: name, salt, tag }) => {
  const h = sha512(file(name));
  const l = leaf(salt, h);
  const note = attestationNote(l, 1, tag);
  return {
    file: name,
    salt: hex(salt),
    hash: hex(h),
    leaf: hex(l),
    root: hex(l),
    n: 1,
    ...(tag !== undefined ? { tag } : {}),
    note: hex(note),
    noteLength: note.length,
  };
});

// --- batch vectors (format check for v0.2; exercises odd-node promotion) ---
function batch(names, tag) {
  const leaves = names.map((name, i) => leaf(SALTS[i], sha512(file(name))));
  const levels = tree(leaves);
  const root = levels.at(-1)[0];
  return {
    files: names,
    salts: names.map((_, i) => hex(SALTS[i])),
    leaves: leaves.map(hex),
    root: hex(root),
    n: names.length,
    ...(tag !== undefined ? { tag } : {}),
    proofs: names.map((_, i) => ({ index: i, path: proof(levels, i) })),
    note: hex(attestationNote(root, names.length, tag)),
  };
}

const vectors = {
  description:
    'Stele protocol v1 test vectors (see README.md, "Protocol"). Hex is lowercase. note = "stele1:" + canonical msgpack (sorted keys, smallest encodings). Files live in test-vectors/files/.',
  single: singles,
  batches: [
    batch(['hello.txt', 'empty.bin']),
    batch(['hello.txt', 'empty.bin', 'pattern.bin']),
    batch(['hello.txt', 'empty.bin', 'pattern.bin', 'unicode.txt', 'hello.txt'], 'batch'),
  ],
  revocations: [0, 127, 51234567].map((r) => ({ revoke_after: r, note: hex(revocationNote(r)) })),
  identities: [
    ['link', 'orcid:0000-0002-1825-0097'],
    ['link', 'dns:lab.example.org'],
    ['unlink', 'web:example.org'],
  ].map(([action, id]) => ({ action, id, note: hex(identityNote(action, id)) })),
};

// --- folder manifest: the exact text that gets signed for test-vectors/files/ ---
const manifestFiles = ['empty.bin', 'hello.txt', 'pattern.bin', 'unicode.txt']; // sorted by UTF-8 bytes
const manifestText = [
  '{',
  '  "stele-manifest": 1,',
  '  "folder": "files",',
  '  "alg": "sha512",',
  '  "exclude": ["*.tmp",".git"],', // also sorted
  '  "files": [',
  manifestFiles.map((f) => `    {"path":"${f}","size":${file(f).length},"sha512":"${hex(sha512(file(f)))}"}`).join(',\n'),
  '  ]',
  '}',
  '',
].join('\n');
vectors.manifest = { folder: 'files', exclude: ['*.tmp', '.git'], text: manifestText, hash: hex(sha512(Buffer.from(manifestText, 'utf8'))) };

// --- log: three anchors of a file that grows, the last one without changes ---
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};
const logId = sha512(Buffer.from('a fixed id, only for this vector')).subarray(0, 32);
const logText = Buffer.from('day 1\nday 2\nday 3\n', 'utf8');
const logAnchors = [];
let previousRoot = Buffer.alloc(64);
[6, 18, 18].forEach((size, i) => {
  const seq = i + 1;
  const hash = sha512(logText.subarray(0, size));
  previousRoot = sha512(Buffer.concat([Buffer.from('stele-log'), logId, SALTS[i], previousRoot, u64(seq), u64(size), hash]));
  const note = Buffer.concat([
    Buffer.from('stele1:'), Buffer.from([0x85, 0xa3]), Buffer.from('alg'), Buffer.from([0xa6]), Buffer.from('sha512'),
    Buffer.from([0xa3]), Buffer.from('log'), Buffer.from([0xc4, 32]), logId,
    Buffer.from([0xa4]), Buffer.from('root'), Buffer.from([0xc4, 64]), previousRoot,
    Buffer.from([0xa3]), Buffer.from('seq'), Buffer.from([seq]), Buffer.from([0xa1]), Buffer.from('v'), Buffer.from([1]),
  ]);
  logAnchors.push({ seq, size, hash: hex(hash), salt: hex(SALTS[i]), root: hex(previousRoot), note: hex(note) });
});
vectors.log = { id: hex(logId), text: logText.toString('utf8'), anchors: logAnchors };

writeFileSync(join(here, 'vectors.json'), JSON.stringify(vectors, null, 2) + '\n');
console.log('wrote test-vectors/vectors.json');
