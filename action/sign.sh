#!/usr/bin/env bash
# Sign files with Stele in CI. Used by action.yml and by this repository's own
# release workflow. Everything comes in through environment variables, so no
# input is ever interpreted as shell code.
#
#   STELE_KEY         contents of the encrypted key file (a secret)
#   STELE_PASSPHRASE  its passphrase (a secret); read by stele itself
#   STELE_FILES       files or folders to sign, one per line
#   STELE_EXCLUDE     optional patterns to leave out of folders, one per line
#   STELE_TAG         optional public label
#   STELE_NETWORK, STELE_ACCOUNT   optional; read by stele itself
#   STELE_BIN         path to the CLI's index.js
set -euo pipefail

: "${STELE_KEY:?the key is empty: add the encrypted key file as a repository secret}"
: "${STELE_PASSPHRASE:?the passphrase is empty: add it as a repository secret}"
: "${STELE_FILES:?no files to sign}"

args=(--yes)
if [ -n "${STELE_TAG:-}" ]; then args+=("--tag=$STELE_TAG"); fi
while IFS= read -r line; do
  line="${line%$'\r'}"
  if [ -n "$line" ]; then args+=("--exclude=$line"); fi
done <<< "${STELE_EXCLUDE:-}"
args+=(--)
while IFS= read -r line; do
  line="${line%$'\r'}"
  if [ -n "$line" ]; then args+=("$line"); fi
done <<< "$STELE_FILES"

# The key file is already encrypted; keep it private and short-lived anyway.
umask 077
dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/stele.XXXXXX")"
trap 'rm -rf "$dir"' EXIT
printf '%s' "$STELE_KEY" > "$dir/key.json"
unset STELE_KEY
if [ -z "${STELE_ACCOUNT:-}" ]; then unset STELE_ACCOUNT; fi

STELE_KEY_FILE="$dir/key.json" node "$STELE_BIN" sign "${args[@]}"
