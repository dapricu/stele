# Stele test vectors

`vectors.json` holds the expected bytes for the sample files in `files/`, using
**fixed salts** (never reuse them for real signing; real salts are random).

| Section | What it fixes |
| --- | --- |
| `single` | v0.1: `hash = SHA-512(file)`, `leaf = SHA-512("stele-leaf" ‖ salt ‖ hash)`, `root = leaf`, and the full note bytes (with and without `tag`, including a 32-byte tag) |
| `batches` | Tree format for v0.2: leaves, root, every Merkle path, note (n = 2, 3, 5; odd levels promote the last node) |
| `revocations` | Note bytes for `{v: 1, revoke_after: R}` |
| `identities` | Note bytes for `{link: id, v: 1}` and `{unlink: id, v: 1}` (ORCID, DNS and web identities) |
| `manifest` | v0.4: the exact text of the folder manifest for `files/`, and its SHA-512 |
| `log` | v0.5: hash, root and note of three anchors of a growing file |

Notes are `"stele1:"` followed by **canonical msgpack**: keys sorted bytewise
(`alg, n, root, tag, v`), smallest integer/string forms, `root` as `bin 8`.
This is the encoding the protocol requires (README.md, "Protocol"), and
verifiers reject notes that are not byte-for-byte canonical.

`generate.mjs` builds the vectors with `node:crypto` and hand-written msgpack
bytes, independently of `@stele/core`, and `packages/core/test/vectors.test.ts`
checks that core produces the same bytes. Regenerate with:

```sh
node test-vectors/generate.mjs
```

`files/` is marked `binary` in `.gitattributes` so line-ending conversion can
never change the hashes.

`verify.mjs` is a second, independent verifier written from the README's protocol
section. `packages/cli/test/independent.test.ts` compares it with Stele's own:

```sh
node test-vectors/verify.mjs <file> [receipt or log file]
```
