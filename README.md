# Stele

[![npm version](https://img.shields.io/npm/v/stele-cli?label=npm&color=0b5d63)](https://www.npmjs.com/package/stele-cli)
[![CI](https://github.com/dapricu/stele/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/dapricu/stele/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-0b5d63)](LICENSE)

**[Website](https://stele.lumirogue.com)** ·
[Install](#install) · [Usage](#usage) · [Protocol](#protocol) ·
[Paper](docs/stele-paper-v5.pdf)

[![Stele: signed records that anyone can check](website/site/og.png)](https://stele.lumirogue.com)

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

> **v0.5:** [logs](#log) that can be audited as they grow, [several
> signatures](#several-signatures) on the same file, and [PDF reports](#report).
> Runs on Algorand **Mainnet** and Testnet; see [Networks and
> Mainnet](#networks-and-mainnet).

## Packages

| Package | What it is |
| --- | --- |
| [`@stele/core`](packages/core) | Fingerprints, salts, Merkle tree, note, receipt and folder manifest encoding, and the complete online verification (raw blocks, revocations, identities). No Node-only APIs. Compiled into the CLI; not on npm by itself. |
| [`stele-cli`](packages/cli) | The `stele` command, on npm: `keygen`, `sign`, `verify`, `log`, `report`, `pdf`, `revoke`, `link`, `unlink`, `identity`. |
| [`test-vectors/`](test-vectors) | Sample files with fixed salts and the expected leaf, root and note bytes. |

## Install

Stele is a **command-line tool**: you type commands such as `stele sign thesis.pdf`
in a terminal window. You don't need to know how to program. It works the same
way on Windows, macOS and Linux.

### Step 1. Open a terminal

- **Windows:** press the Windows key, type `PowerShell` and press Enter.
- **macOS:** press ⌘ + Space, type `Terminal` and press Enter.
- **Linux:** open your distribution's *Terminal* application.

### Step 2. Install Node.js

Stele runs on [Node.js](https://nodejs.org), version 22 or newer.

1. Go to <https://nodejs.org> and download the **LTS** version for your system.
2. Run the installer and accept the defaults.
3. **Close the terminal and open a new one** (so it notices the new program), then check:

   ```sh
   node --version
   ```

   You should see `v22` or a higher number.

### Step 3. Install Stele

```sh
npm install --global stele-cli
```

The package is called `stele-cli`; the command it installs is `stele`. Check it:

```sh
stele --version
stele help
```

### Your first signature

```sh
stele keygen                 # 1. create your key (choose a passphrase and keep it safe)
                             # 2. send a little ALGO to the address it shows
stele sign my-document.pdf   # 3. sign a file: writes my-document.pdf.stele.json next to it
stele verify my-document.pdf # 4. check it: should say VALID
```

This signs on Algorand **Mainnet**, for real. Each signature costs about 0.003
ALGO, and an account must keep 0.1 ALGO, so 1 ALGO is enough for some 300
signatures. Stele shows what it is about to publish and asks you to type
`mainnet` each time.

**To try it for free first**, add `--network testnet` to `keygen` and `sign`, and
get free ALGO at <https://lora.algokit.io/testnet/fund>. See [Networks and
Mainnet](#networks-and-mainnet).

**Where your key lives.** By default `stele` looks for your key in a `.stele`
folder inside the folder you are working in. If you sign files in different
folders, tell Stele where your key is once and for all, *before* running
`stele keygen`:

- Windows: `[Environment]::SetEnvironmentVariable("STELE_KEY_FILE", "$HOME\.stele\mainnet-key.json", "User")`
- macOS: `echo 'export STELE_KEY_FILE="$HOME/.stele/mainnet-key.json"' >> ~/.zshrc`
- Linux: `echo 'export STELE_KEY_FILE="$HOME/.stele/mainnet-key.json"' >> ~/.bashrc`

Then open a new terminal. Back up that key file, and never share it.

The rest of this README explains every command in detail (see [Usage](#usage)).

### Updating to a new version

```sh
npm install --global stele-cli@latest
```

Your key and your receipts are not affected. If you installed v0.3 or earlier by
hand, also remove the `stele` line you added to your profile then: it would keep
running the old version.

### Troubleshooting

| What you see | What to do |
| --- | --- |
| `node` / `npm` / `stele` is *not recognized* or *command not found* | Close the terminal and open a new one. |
| *Running scripts is disabled on this system* (Windows) | Type `npm.cmd` instead of `npm` and `stele.cmd` instead of `stele`. |
| *Permission denied* or `EACCES` when installing (macOS, Linux) | Follow [npm's guide](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally); don't use `sudo`. |
| `no key file at .stele/mainnet-key.json` | You are in a different folder from where you created your key: go back to it, or set `STELE_KEY_FILE` as described above. If your key is for Testnet, add `--network testnet`. |
| `account … has 0.000000 ALGO` | Send some ALGO to your address and try again. On Testnet it is free. |

### For developers

To build from source instead, with [Git](https://git-scm.com) and
[pnpm](https://pnpm.io) 10:

```sh
git clone https://github.com/dapricu/stele.git
cd stele
pnpm install
pnpm build            # then: node packages/cli/dist/index.js help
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
`.stele/mainnet-key.json` (encrypted, see [Key safety](#key-safety)), and prints
its **address**. Send ALGO to that address, or rekey an existing account to it (see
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

#### Signing a folder

```sh
stele sign my-dataset
stele sign my-project --exclude node_modules --exclude "*.tmp"
stele verify my-dataset
```

This lists every file in the folder, at any depth, with its size and
fingerprint. The list (the *manifest*) is written **next to** the folder as
`my-dataset.stele-manifest.json`, with its receipt, and it is what gets signed.
The folder itself is not touched, and the cost is that of one signature.

`stele verify my-dataset` checks the signature, then compares the folder with
the manifest. It lists every file that was **changed**, is **missing** or was
**added**; any of them gives the result `CHANGED` and exit code 1. If the folder
or its manifest has moved, pass `--manifest <path>`.

- **Keep the manifest and its receipt.** Send both along with the folder.
- `--exclude` takes a name, which matches at any depth (`node_modules`,
  `*.tmp`), or a path inside the folder (`build/cache`). `.git`, `.stele`,
  `.DS_Store` and `Thumbs.db` are always left out. The manifest records what was
  left out, and `verify` shows it as *not checked*.
- Symbolic links are not followed: a folder that contains them is refused
  unless they are excluded. Empty folders, dates and permissions are not
  recorded.
- The manifest shows file names and unsalted fingerprints to whoever you give
  it to. Nothing of that goes on-chain.
- To sign a new state of the same folder, move the earlier manifest and receipt
  somewhere safe first; Stele never replaces them.

#### Several signatures

Different accounts can sign the same file or folder: both parties of a contract,
or an auditor who confirms what a company signed. Each one runs `stele sign`
with their own key, next to the earlier receipt:

```sh
stele sign contract.pdf      # first account:  contract.pdf.stele.json
stele sign contract.pdf      # second account: contract.pdf.stele.ABCD2345.json
stele verify contract.pdf    # checks and shows both
```

The second receipt is named after the first 8 characters of its signer's
address. Each signature is independent: nobody needs the others' keys, and
order does not matter. If people work on different computers, just put all the
receipts next to the file. Stele refuses to add a signature if the file has
changed since an earlier one, or if the same account signed it already.

`verify` gives one result for the file and one per signature. The worst decides
the exit code; use `--receipt` to check only one. A signature says who signed,
**not** whether everybody who should have signed did: name them with
[`--signer`](#verify), or check that the accounts shown are the ones you expect.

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
The `--algod-token` is sent only to the first of them. Use nodes that keep all
blocks (*archival*, as AlgoNode's are): with others, old signatures cannot be checked.

Anything printed that comes from outside (tags, receipts, file names, server
replies) has its control characters shown as escapes like ``, so it can't
repaint the terminal to fake a result. For scripts, rely on the exit code or
`--json`.

It also checks whether the signer has **revoked** the signature (see
[Revoke](#revoke)). If so, the result is `REVOKED` with exit code 4. If no
indexer can be reached to look, `verify` stops with exit code 2 instead of
answering VALID; `--skip-revocation-check` verifies without that check and
says so in the output.

**`VALID` tells you who signed, not that it was the right person.** Someone could
change a file and sign it again with a key of their own: it would be valid, by
another account. When you know who should have signed, say so, and Stele checks it
for you:

```sh
stele verify contract.pdf --signer <address> --signer <another address>
```

Every account named must have signed, or the result is `UNEXPECTED` with exit
code 1. Signatures by others do not matter. Get the addresses from the people
themselves, not from the files you are checking.

Exit codes: `0` valid · `1` invalid (with a reason) · `2` could not check
(missing file, network, config) · `3` needs a key, funding or setup ·
`4` valid signature, but revoked by the signer.

### Log

For a file that **keeps growing**, such as a sales ledger, an access log or a
lab notebook in plain text, one signature is not enough: it stops matching as
soon as a line is added. `stele log` signs the file again and again, and links
each time to the one before:

```sh
stele log sales.csv          # run it whenever the file has grown
stele verify sales.csv
```

Each run (an *anchor*) signs everything the file holds so far. `verify` then
shows whether anything already anchored was edited or deleted, which anchor
signed that part, on what date, and around which lines. The record is kept in
`sales.csv.stele-log.json`; keep it with the file. An anchor costs one
signature: about 1.1 ALGO a year for a daily one.

| Result | Meaning |
| --- | --- |
| `VALID` | Everything anchored is as it was signed. Lines added since the last anchor are pointed out: they are not covered yet. |
| `CHANGED` | Something already anchored was edited or deleted. |
| `INCOMPLETE` | There are later anchors on-chain that this copy does not have: it is old, or its end was cut off. |
| `UNEXPECTED` | It is not the log, or not by the account, that you named with `--log-id` or `--signer`. |
| `INVALID` | The log file does not match the chain, or two different versions of one anchor were published. |

- **The file may only grow at its end.** That is how CSV, TXT and JSON Lines
  files work. Word, Excel (`.xlsx`) and databases rewrite the whole file: export
  to CSV, or sign copies with `stele sign`.
- `stele log` refuses to sign if something already anchored has changed, and
  signs nothing if there is nothing new (`--always` does it anyway, to record
  that nothing changed until then).
- `--every 25h` on `verify` warns about gaps longer than that, for a log that
  should be anchored daily. Leave some margin.
- **If someone will audit you, give them the *log id* at the start.** Nothing
  stops an account from keeping two logs; whoever knows the id will not accept
  another one. For the same reason, an auditor should ask for it early on, and
  check it every time: `stele verify sales.csv --log-id <id> --signer <address>`.
  With `--signer`, the log must be kept by one of the accounts named; an auditor's
  signature next to it is not enough.
- An auditor can sign a log with `stele sign sales.csv`, using their own key.
  Their signature covers it up to the last anchor, and stays valid as it grows.
- Only what was anchored is protected. An entry changed before the next anchor,
  or never written, leaves no trace: anchor often.
- The log id, the number of each anchor and its time are **public**. The size and
  the contents are not.

**To run it every night**, use Task Scheduler on Windows or `cron` on macOS and
Linux, with a key made only for this and a small balance:

```sh
# crontab: every day at 23:55. The passphrase file must be readable only by you.
55 23 * * * STELE_PASSPHRASE="$(cat ~/.stele/log-pass)" STELE_KEY_FILE=~/.stele/log-key.json stele log ~/shop/sales.csv --yes
```

`cron` does not know where npm installs programs: if it cannot find `stele`, write
its full path (`command -v stele` shows it).

If a run is interrupted or the network does not answer, run it again: it picks up
where it left off, and never anchors the same thing twice.

### Report

```sh
stele report my-dataset
stele report sales.csv --every 25h --out sales-2026.pdf
```

Runs the same checks as `verify` and writes the findings as a PDF, for people who
do not use a terminal: the result, what changed, who signed and when, every
anchor of a log, and how to repeat the check. Unlike a certificate it is written
whatever the result, with the same exit codes as `verify`.

**The report is a summary, not a proof**: like any PDF, it can be edited. Send it
with the original file and the files Stele wrote next to it.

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
| `orcid:` | On your ORCID record, under *Websites & social links*, a link named “Stele signing address” to `https://lora.algokit.io/mainnet/account/<your address>` (the address may also appear in the biography). |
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

### GitHub Action

Sign build results or datasets from a GitHub workflow:

```yaml
- uses: dapricu/stele@v0.5.0   # or the full commit hash of that version, which cannot be moved
  with:
    files: |
      dist/app.zip
      my-dataset
    key: ${{ secrets.STELE_KEY }}
    passphrase: ${{ secrets.STELE_PASSPHRASE }}
```

Receipts and manifests are written next to the files; upload them with your
release. It signs on Mainnet; use
`network: testnet` to try it out. Other inputs: `exclude`, `tag`, `account` and `version`. The action
installs Node.js 24 in the job.

**Use a key made only for this**, with a small balance, and never your personal
one: anyone who can change your workflows can sign with it. Create it with
`stele keygen --key ci-key.json`, then store the contents of
that file (it is encrypted) and its passphrase as two repository secrets. If it
leaks, `stele revoke` that key; signatures made with your own are not affected.

### Networks and Mainnet

Stele signs on **Mainnet** unless you say otherwise. `--network testnet` (or
`STELE_NETWORK=testnet`) selects Testnet, where ALGO is free: use it to try things
out, not for signatures that matter.

On Mainnet every transaction is permanent and its fee is paid in real ALGO, so
`sign`, `log`, `revoke`, `link` and `unlink` ask you to type `mainnet` before each
one. `--yes` skips this in scripts.

```sh
stele keygen --network testnet               # a separate key for Testnet
                                             # free ALGO: https://lora.algokit.io/testnet/fund
stele sign thesis.pdf --network testnet
stele verify thesis.pdf                      # follows the receipt's network
```

Default endpoints and the key file follow the network
(`.stele/mainnet-key.json`, `.stele/testnet-key.json`), and a key is only ever
used on the network it was created for. `verify` follows the network named in the
receipt.

**Coming from v0.4 or earlier?** The default was Testnet then. Add
`--network testnet` to keep using your Testnet key; receipts are not affected.

Protocol version 1 is stable: notes, receipts and certificates published on
Mainnet will remain readable by every future version of Stele.

### Endpoints and key file

| Flag | Env var | Default |
| --- | --- | --- |
| `--network <name>` | `STELE_NETWORK` | `mainnet` |
| `--algod <url>` (repeatable) | `STELE_ALGOD_URL` (comma-separated) | AlgoNode for the network, e.g. `https://mainnet-api.algonode.cloud` |
| `--algod-token <t>` | `STELE_ALGOD_TOKEN` | *(none)* |
| `--indexer <url>` (repeatable) | `STELE_INDEXER_URL` (comma-separated) | AlgoNode for the network, e.g. `https://mainnet-idx.algonode.cloud` |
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
  "network": "mainnet",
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
- Further signatures of the same file have a receipt each, conventionally named
  `<file>.stele.<first 8 characters of the signer>.json`. They are independent.
- `merkle.path` runs from the leaf up to the root. `side` is the side the
  *sibling* is on: `"left"` means `parent = node(sibling, current)`, `"right"`
  means `parent = node(current, sibling)`. A level where the node moved up
  unpaired adds no step. With one file, `index` is 0 and `path` is empty.
- Losing the receipt means losing the proof, because the salt exists only there.

### Folder manifest

A folder is signed by signing its manifest, a UTF-8 JSON file, exactly like any
other file. Nothing changes on-chain or in the receipt.

```json
{
  "stele-manifest": 1,
  "folder": "my-dataset",
  "alg": "sha512",
  "exclude": [".DS_Store",".git",".stele","Thumbs.db"],
  "files": [
    {"path":"raw/a.csv","size":5,"sha512":"<hex SHA-512 of the file>"}
  ]
}
```

- `path` is relative to the folder, with `/` separators and in Unicode NFC,
  without empty, `.` or `..` parts. Files are in strictly ascending order of the
  UTF-8 bytes of `path`, so none appears twice.
- `exclude` lists what was left out. A pattern without `/` matches the name of a
  file or folder at any depth; one with `/` matches a path from the top. `*` is
  any run of characters and `?` any one character, neither ever `/`; everything
  else is literal and case-sensitive. Excluding a folder excludes its contents.
- `folder` is informational, like `file.name` in a receipt.

A verifier first [verifies](#verification) the manifest as a file, then lists
the folder without following links, leaves out what `exclude` matches, and
compares. The folder matches only if both lists have the same paths and every
size and hash is equal. A link or special file never matches. The verifier must
also say what it left out.

### Logs

A log is a file that only grows. Each *anchor* covers the first `size` bytes of
the file and, through the previous root, every earlier anchor:

```
hash = SHA-512(first size bytes of the file)
root = SHA-512("stele-log" ‖ id ‖ salt ‖ previous root ‖ seq ‖ size ‖ hash)
```

- `id`: 32 random bytes, chosen with the first anchor and the same in all of them.
- `salt`: 32 random bytes, new for each anchor.
- `previous root`: the root of the anchor before, or 64 zero bytes for the first.
- `seq`: 1, 2, 3… and `size`, each as 8 bytes, big-endian. `size` never decreases.

It is published as a 0-ALGO self-payment, always by the same account, with the
note `"stele1:" ‖ msgpack({alg: "sha512", log: <id>, root: <root>, seq: <seq>, v: 1})`,
canonical as always: `log` as `bin 8` of 32 bytes and `root` of 64. Verifiers from
before v0.5 do not know this note and reject it; it does not affect other notes.

The log file `<file>.stele-log.json` holds what is needed to recompute the roots:

```json
{
  "stele-log": 1,
  "network": "mainnet",
  "signer": "<58-character Algorand address>",
  "id": "<hex, 32 bytes>",
  "alg": "sha512",
  "file": {"name":"sales.csv"},
  "anchors": [
    {"seq":1,"txid":"<transaction id>","round":51234567,"size":1024,"hash":"<hex, 64 bytes>","salt":"<hex, 32 bytes>"}
  ]
}
```

A verifier:

1. Hashes the beginning of the file up to each `size` and compares it with `hash`.
   The first that differs is where the change is; all later ones differ too.
2. Recomputes every root from the log file, and checks each anchor's transaction as
   in [Verification](#verification), steps 3 and 4: from its raw block, a self-payment
   by `signer`, with a locally verified Falcon-1024 signature, and with this `id`,
   `seq` and `root`. Rounds must not decrease.
3. Asks an indexer for all notes by `signer` that start with
   `"stele1:" 0x85 0xa3 "alg" 0xa6 "sha512" 0xa3 "log" 0xc4 0x20 ‖ id`, and checks in
   its block each one the log file does not list. A higher `seq` means the copy is
   not complete; one already used means two histories were published. If this search
   cannot be completed, the verifier must say so and not report the log as valid.
4. Applies [revocations](#revocation) to each anchor. Unlisted anchors from after a
   revocation's round are ignored, so a stolen key cannot discredit the log.

An indexer could hide anchors in step 3, as it could a revocation: use several, or
ones you trust.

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
     (Mainnet: `wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=`,
     Testnet: `SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=`);
   - is a payment of 0 ALGO with sender = receiver = `signer`, and does not
     close the account;
   - has a note that starts with `stele1:`, decodes, has a supported `v` and
     `alg`, and whose `root` equals the root from step 2, with
     `merkle.index` < `n` and a path whose shape fits that index in a batch of
     `n`;
   - was authorised by a **Falcon-1024 signature**, not Ed25519: the signed
     transaction carries `pqsig` with scheme `"f1"`. The signature must
     **verify locally** over `"TX" ‖ msgpack(txn)`, and the public key in it
     must give the address of the sender, or of the authorising address (`sgnr`)
     if the account was rekeyed (see [Falcon addresses](#falcon-addresses)).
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

An indexer only says where to look. If a transaction it lists cannot be read from
its block, for example because the node only keeps recent blocks, the verifier
must stop and say so: it could be a revocation. The same goes for an indexer that
has not yet read as far as the round of the signature.

### Falcon addresses

The address of a Falcon-1024 public key is not the key itself, as with Ed25519,
but a hash of it:

```
raw     = SHA-512/256("PQA" ‖ "f1" ‖ salt ‖ public key)
address = base32(raw ‖ last 4 bytes of SHA-512/256(raw))      58 characters, no padding
```

`salt` is one byte: the lowest value, from 0, for which `raw` could not also be an
Ed25519 public key. That is, read `raw` as a little-endian number without its top
bit, reduce it modulo 2²⁵⁵ − 19 to get `y`, and there is no `x` with
−x² + y² = 1 + d·x²·y². The signature carries this salt (`slt`, absent if 0), and
the verifier must check that it is that lowest value. This is Algorand's rule;
algosdk has it as `addressFromPQKey`.

[`test-vectors/verify.mjs`](test-vectors/verify.mjs) is a second verifier written
only from this section, without Stele's code or algosdk. The tests check that both
give the same answer, also for thousands of damaged proofs.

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
