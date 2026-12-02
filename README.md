# Stele

*Developed by **shark.lumirogue.algo**.*

Stele proves that **a specific Algorand account signed a specific file before a
specific date**. The account is a native **Falcon-1024** (post-quantum) account,
so the signature stays valid once quantum computers exist. Files never leave your
machine; only a salted SHA-512 fingerprint goes on-chain, in the note of a
0-ALGO self-payment.

Stele is a protocol plus a reference implementation, not a hosted service. Each
person signs with their own account, and anyone can verify without asking
permission. The [Protocol](#protocol) section below has every rule needed to
write an independent verifier, so proofs stay checkable even if this project
disappears.

> **v0.3:** runs on Algorand **Mainnet** and Testnet, with batches,
> revocation, PDF certificates and identity declarations (ORCID, DNS, website)
> confirmed in both directions. See [Networks and Mainnet](#networks-and-mainnet).

## Packages

| Package | What it is |
| --- | --- |
| [`@stele/core`](packages/core) | Fingerprints, salts, Merkle tree, note and receipt encoding, and the complete online verification (raw blocks, revocations, identities). No Node-only APIs. |
| [`stele`](packages/cli) | Node.js CLI: `keygen`, `sign`, `verify`, `pdf`, `revoke`, `link`, `unlink`, `identity`. |
| [`test-vectors/`](test-vectors) | Sample files with fixed salts and the expected leaf, root and note bytes. |

## Install

Stele is a **command-line tool**: you type commands such as `stele sign thesis.pdf`
in a terminal window. You don't need to know how to program. Setting it up takes
about ten minutes and works the same way on Windows, macOS and Linux.

You will install two free programs (Node.js and pnpm), download Stele, build it
once, and create a short command so that typing `stele` runs it.

### Step 1. Open a terminal

- **Windows:** press the Windows key, type `PowerShell` and press Enter.
- **macOS:** press ⌘ + Space, type `Terminal` and press Enter.
- **Linux:** open your distribution's *Terminal* application.

Keep this window open: every command below is typed (or pasted) into it, followed
by Enter.

### Step 2. Install Node.js

Stele runs on [Node.js](https://nodejs.org), version 22 or newer.

1. Go to <https://nodejs.org> and download the **LTS** version for your system.
2. Run the installer and accept the defaults.
3. **Close the terminal and open a new one** (so it notices the new program), then check:

   ```sh
   node --version
   ```

   You should see something like `v22.12.0` or `v24.11.0`. If you see
   "command not found" or "not recognized", restart your computer and try again.

### Step 3. Install pnpm

[pnpm](https://pnpm.io) is the tool that downloads Stele's building blocks and
builds it. Install it with the `npm` command that came with Node.js:

```sh
npm install --global pnpm@10
```

Then check it worked:

```sh
pnpm --version
```

On macOS or Linux, if you get a "permission denied" error, follow the
installation guide at <https://pnpm.io/installation> instead.

### Step 4. Download Stele

Choose **one** of these (while the repository is private, you need to be signed in to GitHub with access to it):

- **Without Git (easiest):** on the project's GitHub page, click the green
  **Code** button, then **Download ZIP**. Unzip it somewhere you will remember,
  for example your Documents folder.
- **With Git:** if you have [Git](https://git-scm.com) installed:

  ```sh
  git clone https://github.com/dapricu/stele.git
  ```

Now move the terminal into that folder with `cd` followed by the folder's
location. For example:

```sh
cd Documents/stele
```

Tip: type `cd ` (with a space) and then drag the folder from your file explorer
onto the terminal window; it fills in the location for you.

### Step 5. Build Stele

Still in the Stele folder, run these two commands. The first downloads what
Stele needs; the second builds it. Each takes a minute or less.

```sh
pnpm install
pnpm build
```

### Step 6. Create the `stele` command

So far Stele can be run as `node packages/cli/dist/index.js`, which is long to
type. Create a short `stele` command instead. Replace the example location with
the real location of your Stele folder.

**Windows (PowerShell).** Run this once to add the command to your PowerShell
profile, so it is there every time you open PowerShell:

```powershell
if (!(Test-Path $PROFILE)) { New-Item -ItemType File -Force $PROFILE }
Add-Content $PROFILE 'function stele { node "C:\Users\YOU\Documents\stele\packages\cli\dist\index.js" @args }'
```

Close PowerShell and open it again. If you see a red message saying that
*running scripts is disabled*, Windows is blocking your profile. In that case,
paste this line each time you open PowerShell instead (it lasts until you close
the window):

```powershell
function stele { node "C:\Users\YOU\Documents\stele\packages\cli\dist\index.js" @args }
```

**macOS (zsh, the default since 2019):**

```sh
echo 'alias stele="node $HOME/Documents/stele/packages/cli/dist/index.js"' >> ~/.zshrc
source ~/.zshrc
```

**Linux (bash):**

```sh
echo 'alias stele="node $HOME/Documents/stele/packages/cli/dist/index.js"' >> ~/.bashrc
source ~/.bashrc
```

### Step 7. Check that it works

```sh
stele --version
stele help
```

You should see the version number (for example `0.3.0`) and the list of
commands. Stele is installed.

### Your first signature

```sh
stele keygen                 # 1. create your key (choose a passphrase and keep it safe)
                             # 2. fund the address it shows at https://lora.algokit.io/testnet/fund
stele sign my-document.pdf   # 3. sign a file: writes my-document.pdf.stele.json next to it
stele verify my-document.pdf # 4. check it: should say VALID
```

**Where your key lives.** By default `stele` looks for your key in a `.stele`
folder inside the folder you are working in. If you sign files in different
folders, tell Stele where your key is once and for all, by adding one more line
to your profile (Step 6) *before* running `stele keygen`:

- Windows: `Add-Content $PROFILE '$env:STELE_KEY_FILE = "$HOME\.stele\testnet-key.json"'`
- macOS: `echo 'export STELE_KEY_FILE="$HOME/.stele/testnet-key.json"' >> ~/.zshrc`
- Linux: `echo 'export STELE_KEY_FILE="$HOME/.stele/testnet-key.json"' >> ~/.bashrc`

Then open a new terminal. Back up that key file, and never share it.

These steps use Testnet, where ALGO is free. When you are ready to sign for
real, do the same on Mainnet: see [Networks and Mainnet](#networks-and-mainnet).

The rest of this README explains every command in detail (see [Usage](#usage)).

### Updating to a new version

Download the new version (or run `git pull` in the Stele folder if you used
Git), then, in the Stele folder:

```sh
pnpm install
pnpm build
```

Your key and your receipts are not affected.

### Troubleshooting

| What you see | What to do |
| --- | --- |
| `node` / `pnpm` / `stele` is *not recognized* or *command not found* | Close the terminal and open a new one. For `stele`, check that the location in Step 6 is exactly where your Stele folder is. |
| `Cannot find module …\dist\index.js` | You skipped Step 5, or the location in Step 6 is wrong. Run `pnpm build` in the Stele folder. |
| *Running scripts is disabled on this system* (Windows) | Use the one-line command from Step 6 each time you open PowerShell. |
| `no key file at .stele/testnet-key.json` | You are in a different folder from where you created your key. Go back to that folder, or set `STELE_KEY_FILE` as described above. |
| `account … has 0.000000 ALGO` | Fund your address (Testnet ALGO is free) and try again. |

### For developers

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

`pnpm typecheck` and `pnpm test` build `@stele/core` first, so they work on a
fresh clone in any order. Requires Node.js ≥ 22 and pnpm 10; everything is
JavaScript or WebAssembly, with no native modules to compile, and CI runs the
tests on Windows, macOS and Linux.

## Usage

```sh
stele help            # all commands
stele help sign       # options and examples for one command
stele --version
```

Output is coloured in a terminal and plain when piped. Set `NO_COLOR=1` to
turn colour off.

### Create a key

```sh
stele keygen
```

This asks for a passphrase, creates a Falcon-1024 key in
`.stele/testnet-key.json` (encrypted, see [Key safety](#key-safety)), and prints
its **address**. Fund that address with Testnet ALGO (for example at
<https://lora.algokit.io/testnet/fund>), or rekey an existing account to it (see
below). It never overwrites an existing key; use `--key <path>` for more than one.

### Sign

```sh
stele sign contract.pdf [--tag paper] [--pdf]
stele sign chapter1.docx chapter2.docx data.csv
stele sign "results/*.csv"
```

Any number of files go into **one transaction**. Each file gets its own random
salt and its own receipt, and the Merkle root of all of them goes on-chain. The
cost is the same for 1 file or 1,000: about 0.003 ALGO (Falcon-signed
transactions pay a fee surcharge, which `stele` asks algod for via simulate).
The account must also keep Algorand's 0.1 ALGO minimum balance.

Wildcards in the file name (`*`, `?`) are expanded by Stele itself, so they
work in PowerShell too; receipts and certificates are never picked up by them.
Files are hashed by streaming, so their size doesn't matter. Every receipt is
written as a draft *before* the transaction is sent, so a crash can't lose a
salt.

#### Signing as an existing account (rekey)

If you already have an Algorand account, you can keep its address and make it
post-quantum. Rekey it to your Falcon address with your wallet, then sign with
`--account`:

```sh
stele sign contract.pdf --account <your existing address>
```

Before signing, `stele` checks on-chain that the account is rekeyed to your
Falcon key, and refuses otherwise. In that case, only the account itself needs
funds; the Falcon address does not.

**Stele never signs with a key that is not post-quantum.** An account still
controlled by an Ed25519 key, or rekeyed to any key other than yours, is refused.

`sign` writes `<file>.stele.json` next to each file. **Keep each receipt with
its file.** It holds the random salt, and without it the signature can't be
verified. `--tag` is stored on-chain and is **public**.

### Verify

```sh
stele verify contract.pdf [--receipt path/to/receipt.stele.json] [--json]
```

This runs the checks listed under [Verification](#verification) and prints the
signer, the identities the signer has declared (see [Declare your
identity](#declare-your-identity)), the round and the block time. It needs no
key or passphrase, and it follows the network named in the receipt.

`verify` reads the transaction from the **raw block** served by algod. It
recomputes the txid and verifies the Falcon signature itself, so it does not
take any server's word for them. The receipt's round says which block to read;
an indexer is only asked for the round if that one is wrong. To avoid trusting
a single node, give several independent `--algod` endpoints: `verify` fetches
the block from each and refuses to answer unless they all serve the same bytes.
The `--algod-token` is sent only to the first of them.

Anything printed that comes from outside (tags, receipts, file names, server
replies) has its control characters shown as escapes like ``, so it can't
repaint the terminal to fake a result. For scripts, rely on the exit code or
`--json`.

It also checks whether the signer has **revoked** the signature (see
[Revoke](#revoke)). If so, the result is `REVOKED` with exit code 4. If no
indexer can be reached to look, `verify` stops with exit code 2 instead of
answering VALID; `--skip-revocation-check` verifies without that check and
says so in the output.

Exit codes: `0` valid · `1` invalid (with a reason) · `2` could not check
(missing file, network, config) · `3` needs a key, funding or setup ·
`4` valid signature, but revoked by the signer.

### Revoke

```sh
stele revoke --after now
stele revoke --after 69831000
```

Use this if your key may have leaked, or when you retire it. It publishes,
**permanently and publicly**, that signatures by your account confirmed after
that round must be treated as revoked. From then on `verify` reports them as
`REVOKED`, and `pdf` refuses to make certificates for them. Earlier signatures
stay valid. The round can be in the past, if you find out about a leak late.
It shows what it will do and asks you to type `revoke`; `--yes` skips that, for
scripts.

### Declare your identity

An Algorand address is not a name. To let others see who is behind your
signatures, declare an identity, then confirm it from the identity's side:

```sh
stele link orcid:0000-0002-1825-0097     # an ORCID iD
stele link dns:lab.example.org           # a domain, via a DNS TXT record
stele link web:example.org               # a domain, via /.well-known/stele.json
stele identity                           # show your identities and their status
stele unlink dns:lab.example.org         # withdraw one
```

`link` publishes a permanent, Falcon-signed declaration on-chain (it asks you to
type `link` first) and then prints what to add on the other side:

| Identity | What to publish |
| --- | --- |
| `orcid:` | On your ORCID record, under *Websites & social links*, a link named “Stele signing address” to `https://lora.algokit.io/testnet/account/<your address>` (the address may also appear in the biography). |
| `dns:` | A TXT record at `_stele.<domain>` with the value `stele-address=<your address>`. |
| `web:` | A file at `https://<domain>/.well-known/stele.json` (served directly, without redirects) containing `{"stele": 1, "addresses": ["<your address>"]}`. |

`verify` and `identity` show an identity as **confirmed** only when **both
sides agree**: the address declared the identity on-chain, *and* the identity
lists the address. Either half alone is shown as *NOT confirmed*. This matters:
anyone can list any address on their own ORCID record, and anyone can claim any
ORCID iD on-chain; only the pair cannot be faked. For ORCID, the date the link
was added to the record is shown, which helps when priority is disputed.
Declarations made after a revocation's round are ignored, so a stolen key cannot
be used to attach a thief's identity.

### PDF certificate

```sh
stele pdf contract.pdf [--out certificate.pdf] [--force]
```

This verifies the file first and writes `contract.pdf.stele.pdf` only if it is
valid and not revoked. It is a one-page A4 certificate with:
- the signer, the block time and round, and the file's SHA-512 fingerprint;
- the transaction id, with a QR code that opens it in a block explorer;
- instructions for checking it.

The name in the headline is the name of the file you checked. If the receipt
stores a different name, the certificate shows it separately as "Name in the
receipt", since that name is not part of the fingerprint.

`pdf` never writes over the file being checked or its receipt. It replaces an
existing file at the output path only if that file is an earlier Stele
certificate, or if you pass `--force`.

The `.stele.json` receipt is **embedded in the PDF as an attachment**, so the
PDF alone is enough to verify later:

```sh
stele verify contract.pdf --receipt contract.pdf.stele.pdf
```

`stele sign … --pdf` signs and writes the certificate in one step. The PDF uses
the standard PDF fonts, which cannot draw some characters (for example CJK
file names); those show as `?`, while the exact name stays in the embedded
receipt.

### Networks and Mainnet

`--network testnet|mainnet` (or `STELE_NETWORK`) selects the network; Testnet is
the default. Default endpoints and the key file follow the network
(`.stele/testnet-key.json`, `.stele/mainnet-key.json`), and a key is only ever
used on the network it was created for. `verify` follows the network named in
the receipt.

**Use Mainnet for attestations that matter**, and Testnet to try things out
(Testnet ALGO is free). On Mainnet every transaction is permanent and its fee is
paid in real ALGO, so `sign`, `revoke`, `link` and `unlink` show what they are
about to publish and ask you to type `mainnet` before each transaction (`--yes`
skips this in scripts). To set up Mainnet:

```sh
stele keygen --network mainnet               # a separate key for Mainnet
                                             # send ALGO to the address it shows
stele sign thesis.pdf --network mainnet
stele verify thesis.pdf                      # follows the receipt's network
```

To use Mainnet by default, set `STELE_NETWORK=mainnet` in your profile.

Protocol version 1 is stable: notes, receipts and certificates published on
Mainnet will remain readable by every future version of Stele.

### Endpoints and key file

| Flag | Env var | Default |
| --- | --- | --- |
| `--network <name>` | `STELE_NETWORK` | `testnet` |
| `--algod <url>` (repeatable) | `STELE_ALGOD_URL` (comma-separated) | AlgoNode for the network, e.g. `https://testnet-api.algonode.cloud` |
| `--algod-token <t>` | `STELE_ALGOD_TOKEN` | *(none)* |
| `--indexer <url>` (repeatable) | `STELE_INDEXER_URL` (comma-separated) | AlgoNode for the network, e.g. `https://testnet-idx.algonode.cloud` |
| `--key <path>` | `STELE_KEY_FILE` | `.stele/<network>-key.json` |
| `--account <address>` | `STELE_ACCOUNT` | the Falcon key's own address |
| `--max-fee <ALGO>` | `STELE_MAX_FEE` | `0.003`, the normal fee of a signature |
| *(prompt)* | `STELE_PASSPHRASE` | asked in the terminal, without echo |

Before signing, `stele` checks that the exact parameters the transaction is
built from belong to the selected network, and refuses anything else; `sign` uses the
first `--algod`. The fee comes from what that node reports, so `stele` refuses
to pay more than `--max-fee` per transaction. The default is 0.003 ALGO,
exactly the normal fee of a Falcon-signed transaction, so any higher fee is
refused and nothing is signed. When the network is congested the real fee can
rise for a while; if you accept that, raise the limit for that run, e.g.
`--max-fee 0.01`.

## Key safety

- The secret is a 25-word Algorand mnemonic. The Falcon key is derived from
  it with algosdk's `pq25WordMnemonicToSeed(mnemonic, "f1")` and deterministic
  Falcon key generation.
- On disk it is **encrypted with your passphrase**: scrypt (N = 2¹⁷, r = 8,
  p = 1, about 128 MiB per guess) turns the passphrase into a 256-bit key, and
  AES-256-GCM encrypts the mnemonic. The file header (address, network, scheme,
  parameters) is authenticated too, so any edit is detected. These are
  symmetric primitives with 256-bit keys, which keep about 128-bit security
  even against quantum computers. Passphrases must be at least 12 characters.
- The passphrase is asked for in the terminal without echo. For scripts,
  `STELE_PASSPHRASE` works but is less safe, since environment variables can
  leak.
- **If you lose the passphrase, the key is gone.** Back up the file and keep
  the passphrase somewhere safe, separately.
- Before asking for the passphrase, `stele` shows which key file and Falcon
  address it is about to use. The default key file is relative to the current
  folder, so check that line when working in a folder you did not create.
- Unencrypted key files from pre-release builds are refused (create a new key
  with `stele keygen`), so a key file planted in a folder is never adopted.
- `stele` never prints the mnemonic or the secret key, never quotes a key
  file's contents in an error, and never overwrites an existing key file.
  `.stele/` is in `.gitignore`.
- On Windows the file gets the permissions of its folder (`0600` applies on
  macOS and Linux only). Keep it in a folder only you can read.

## Protocol

Protocol version 1. `‖` is byte concatenation; quoted strings are their ASCII
bytes; hex is lowercase.

### Pieces

| Piece | What it is | Where it lives |
| --- | --- | --- |
| Identity | An Algorand account authorised by a Falcon-1024 key. Its address is the "who". | Algorand |
| Attestation | A 0-ALGO payment from the identity to itself, carrying a fingerprint in its note. Its confirmation round is the "when". | Algorand |
| Receipt | A `<file>.stele.json` file with everything needed to verify: txid, salt, Merkle path. | Next to the document |
| Document | The original file. Never uploaded. | Wherever its owner keeps it |

### Fingerprints and Merkle tree

For each file:

```
h    = SHA-512(file bytes)
salt = 32 cryptographically random bytes, unique per file
leaf = SHA-512("stele-leaf" ‖ salt ‖ h)
```

Inner nodes: `node = SHA-512("stele-node" ‖ left ‖ right)`.

- Leaves keep the order the files were given in.
- If a level has an odd number of nodes, the last node moves up to the next
  level unchanged (it is not duplicated).
- With one file, `root = leaf`.

The salt stops anyone from confirming a guessed file against the chain.
SHA-512 leaves a wide margin against quantum collision attacks. The two
domain prefixes stop a leaf from being passed off as an inner node, or the
reverse.

### On-chain note

The attestation's note field is:

```
"stele1:" ‖ msgpack(map)
```

| Key | Type | Value |
| --- | --- | --- |
| `alg` | string | Fingerprint algorithm: `"sha512"` |
| `n` | integer ≥ 1 | Number of files in the batch |
| `root` | binary, 64 bytes | Merkle root |
| `tag` | string, optional | **Public** UTF-8 label, at most 32 bytes |
| `v` | integer | Protocol version: `1` |

Signers write **canonical msgpack**: keys sorted bytewise as listed above,
integers and strings in their smallest form, and `root` as `bin 8`. Verifiers
**reject** any note that is not exactly canonical: decoding and re-encoding it
must give the same bytes. That rules out duplicate keys, unknown keys, other
key orders and non-minimal encodings, so every implementation reads a note the
same way. A single-file note without a tag is 96 bytes,
well under Algorand's 1024-byte note limit.

### Revocation

A revocation is a 0-ALGO self-payment by the identity with the note
`"stele1:" ‖ msgpack({revoke_after: <round>, v: 1})`. Attestations by that
address confirmed in a round **greater than** `revoke_after` must be reported
as revoked. `revoke_after` may be earlier than the revocation itself (a leak
found late) or later (planned retirement).

Revocation notes **must** be canonical (keys sorted, so the bytes start with
`"stele1:" 0x82 0xac "revoke_after"`). That fixed prefix lets a verifier ask an
indexer for all revocations by an address. Each one the indexer returns is then
read from its raw block and checked like an attestation, so an indexer can't
invent a revocation. It could *hide* one, so use indexers you trust, and
several if you can. A verifier that cannot check for revocations, or cannot
check all candidates (Stele stops at 2,000), must say so rather than report the
signature as simply valid.

### Identity

An identity declaration is a 0-ALGO self-payment by the address with the note
`"stele1:" ‖ msgpack({link: <identity>, v: 1})`, or `{unlink: <identity>, v: 1}`
to withdraw it. `<identity>` is one of:

| Form | Example | Canonical form |
| --- | --- | --- |
| `orcid:<iD>` | `orcid:0000-0002-1825-0097` | 16 digits in groups of four, last one `0–9` or `X`, valid ISO 7064 MOD 11-2 check digit |
| `dns:<domain>` | `dns:lab.example.org` | lowercase, no trailing dot |
| `web:<domain>` | `web:example.org` | lowercase, no trailing dot |

Notes must be canonical, with the identity in canonical form, so their bytes
start with `"stele1:" 0x82 0xa4 "link"` or `"stele1:" 0x82 0xa6 "unlink"`.
A verifier finds them with an indexer by those prefixes, re-reads each from its
block, and keeps only zero-value self-payments authorised by a locally verified
Falcon-1024 signature. For each identity, the latest declaration (by round)
decides whether it is currently linked. Declarations confirmed after the
smallest `revoke_after` of the address's revocations are ignored.

An on-chain declaration is only half of a link. A verifier reports an identity
as **confirmed** only if the identity also lists the address:

- **ORCID:** the public record (`https://pub.orcid.org/v3.0/<iD>/person`)
  contains the 58-character address in a website URL, the biography or a
  keyword. The record's creation date for that entry is reported.
- **DNS:** a TXT record at `_stele.<domain>` whose value is exactly
  `stele-address=<address>`.
- **Web:** `https://<domain>/.well-known/stele.json`, fetched without
  following redirects, is a JSON object whose `addresses` array contains the
  address (as a string, or as an object with an `address` field).

Identity checks are informational: if a source cannot be reached, the
verification result is unchanged and the identity is reported as not checked.

### Receipt

```json
{
  "protocol": "stele",
  "v": 1,
  "network": "testnet",
  "txid": "<52-character transaction id>",
  "round": 51234567,
  "signer": "<58-character Algorand address>",
  "alg": "sha512",
  "file": { "name": "contract.pdf", "hash": "<hex SHA-512 of the file>" },
  "salt": "<hex, 32 bytes>",
  "merkle": { "index": 0, "path": [ { "side": "left", "hash": "<hex>" } ] }
}
```

- `round` and `signer` are convenience copies. Verifiers re-read them from the
  chain and never trust them.
- `file.name` is not part of the fingerprint.
- `merkle.path` runs from the leaf up to the root. `side` is the side the
  *sibling* is on: `"left"` means `parent = node(sibling, current)`, `"right"`
  means `parent = node(current, sibling)`. A level where the node moved up
  unpaired adds no step. With one file, `index` is 0 and `path` is empty.
- Losing the receipt means losing the proof, because the salt exists only there.

### Verification

Given a file and its receipt, a verifier:

1. Computes `h` from the file and checks it equals `file.hash`.
2. Computes the leaf from `salt` and `h`, then folds `merkle.path` onto it to
   get a root.
3. Reads the transaction from the raw block of its round
   (`GET /v2/blocks/{round}?format=msgpack` on algod). Blocks strip the
   genesis fields from each transaction, so they are restored before hashing;
   the recomputed txid must equal `txid`. The receipt's `round` is only a hint;
   if the transaction is not in that block, an indexer can supply the round.
4. Checks that the transaction:
   - is on the network the receipt names, compared by **genesis hash**
     (Testnet: `SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=`);
   - is a payment of 0 ALGO with sender = receiver = `signer`, and does not
     close the account;
   - has a note that starts with `stele1:`, decodes, has a supported `v` and
     `alg`, and whose `root` equals the root from step 2, with
     `merkle.index` < `n` and a path whose shape fits that index in a batch of
     `n`;
   - was authorised by a **Falcon-1024 signature**, not Ed25519: the signed
     transaction carries `pqsig` with scheme `"f1"`. The signature must
     **verify locally** over `"TX" ‖ msgpack(txn)`, and the public key in it
     must derive (algosdk `addressFromPQKey`, canonical salt) to the sender,
     or to the authorising address (`sgnr`) if the account was rekeyed.
5. Looks for [revocations](#revocation) by the signer, and reports the
   attestation as revoked if one covers its round.
6. Looks up the signer's [identity declarations](#identity) and reports each
   as confirmed only if both sides agree.
7. Reports the signer, the confirmed round and the block timestamp.

Rekeying changes the key that authorises an address but keeps the address.
Old attestations stay valid.

What is still trusted: that the algod node(s) serve the real block. Checking
the block's own certificate, or following Algorand's Falcon-signed State
Proofs, would remove that too; Stele does not do it yet.

### What a valid result means

- **It proves** that the file existed byte for byte, that this account signed
  it, and that it did so no later than round R.
- **It does not prove** that the content is true or original, who is behind
  the address, or that the file did not exist earlier.
- **It reveals publicly** how often and when each address signs, and the `tag`
  if one was used.

Background: this automates and extends the manual method in Krägeloh,
Bartholomew & Medvedev (2026), *Quantum-Resistant Timestamping for Open
Science: A Non-Technical Guide*, Journal of Psychology and AI 2(1),
DOI 10.1080/29974100.2026.2639409. That method puts a SHA-256 hash in the note
of a self-payment signed by an ordinary Ed25519 wallet.

## Author

Stele was developed by **shark.lumirogue.algo**.

## Licence

[Apache License 2.0](LICENSE). This covers the code, the test vectors and this
README, including the protocol description. Anyone may implement the protocol,
in open or closed software.
