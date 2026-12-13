#!/usr/bin/env bash
# Installs the pinned k6 release binary for the load test (V2-15 15-05, P1-41, 15-PLAN D-4; the binary is pre-approved in
# 15-PLAN). Used by the nightly `k6` job and locally by scripts/perf/k6-run.mjs. k6 only ever targets the loopback e2e server
# (perf/k6/journeys.js refuses any other base URL); this script only downloads the release from GitHub.
#
# The tarball is verified against a SHA-256 pinned here AND against the release's checksums file (itself pinned), so a
# swapped release asset fails either way, before anything is unpacked. To upgrade: pick a release at least two weeks old,
# read the digests from `gh api repos/grafana/k6/releases/tags/<tag>` (assets[].digest), update all three values below
# in one reviewed PR. v1.8.3 (2026-11-13) is the maintained 1.x line; 2.x changes the scripting API and is not adopted.
#
# Usage: scripts/ci/install-k6.sh [install-dir]   (default: $K6_BIN_DIR or <repo>/.cache/k6-bin, git-ignored)
# Prints the installed binary path on the last line. Idempotent: a verified install is reused.
set -euo pipefail
umask 022

VERSION="1.8.3"
ASSET="k6-v${VERSION}-linux-amd64.tar.gz"
ASSET_SHA256="c4f9525c6fbd544a27e9bd72edbb318627ecdb16a4b9cd0ffd8b6ea1006bd8a3"
CHECKSUMS_SHA256="40ef1a1d2f1dfb0359d6394950b1928a7f9837f705f2cfc6367cb9652c7e8501"
BASE="https://github.com/grafana/k6/releases/download/v${VERSION}"

if [[ "$(uname -s)" != "Linux" || "$(uname -m)" != "x86_64" ]]; then
  echo "install-k6: this script installs the linux-amd64 build only (CI runner, dev VM). On another platform, use the" >&2
  echo "pinned release for it and verify it against ${BASE}/k6-v${VERSION}-checksums.txt" >&2
  exit 2
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="${1:-${K6_BIN_DIR:-$HERE/../../.cache/k6-bin}}"
mkdir -p "$DEST"
DEST="$(cd "$DEST" && pwd)"

marker="$DEST/.k6-${VERSION}-${ASSET_SHA256}"
if [[ -f "$marker" && -x "$DEST/k6" ]]; then
  "$DEST/k6" version > /dev/null
  echo "$DEST/k6"
  exit 0
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 -o "$tmp/$ASSET" "${BASE}/${ASSET}"
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 -o "$tmp/checksums.txt" \
  "${BASE}/k6-v${VERSION}-checksums.txt"

(
  cd "$tmp"
  echo "${CHECKSUMS_SHA256}  checksums.txt" | sha256sum --check --strict --quiet
  echo "${ASSET_SHA256}  ${ASSET}" | sha256sum --check --strict --quiet
  grep -E "^${ASSET_SHA256}  ${ASSET}\$" checksums.txt > /dev/null || {
    echo "install-k6: pinned digest not found in the release checksums file" >&2
    exit 1
  }
)

tar -xzf "$tmp/$ASSET" -C "$tmp" "k6-v${VERSION}-linux-amd64/k6"
rm -f "$DEST"/.k6-*
install -m 0755 "$tmp/k6-v${VERSION}-linux-amd64/k6" "$DEST/k6"
"$DEST/k6" version
touch "$marker"
echo "$DEST/k6"
