# stele-cli

Prove that **a specific Algorand account signed a specific file, or a whole
folder, before a specific date**. Signatures are **Falcon-1024**
(post-quantum), files never leave your computer, and anyone can verify the
result against the raw Algorand blocks.

```sh
npm install --global stele-cli   # needs Node.js 22 or newer

stele keygen                     # create an encrypted key, then fund its address
stele sign thesis.pdf            # one file...
stele sign my-dataset            # ...or a whole folder, in one transaction
stele verify thesis.pdf          # who signed it, and when
stele verify my-dataset          # also lists files changed, missing or added
stele log sales.csv              # a file that keeps growing: run it every night
stele report sales.csv           # the findings as a PDF
stele help
```

It signs on Algorand Mainnet. Each signature costs about 0.003 ALGO, whatever the
number of files, and Stele asks before every transaction. To try it for free, add
`--network testnet`.

The full guide and the protocol, with everything needed to write an
independent verifier, are at <https://github.com/dapricu/stele>.

Developed by **shark.lumirogue.algo**. [Apache-2.0](LICENSE).
