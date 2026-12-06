#!/usr/bin/env bash
# Checks what this system is built from against OSV.dev, the open
# vulnerability database that gathers the GitHub, npm, Go and Debian advisories.
#
#   1. The npm packages in package-lock.json. Any known vulnerability fails.
#   2. Optionally, a container image (the database image): every Debian
#      package in it. This is reported, not failed on: most findings there
#      have no fixed package yet (docs/security/README.md says how they are
#      handled).
#
# Reports go to reports/vulnerabilities/.
#
# Usage: bash scripts/security/scan-vulnerabilities.sh [image]
set -euo pipefail

# osv-scanner v2.7.0 (released 2026-10-12), pinned by the digest of its image index.
OSV=ghcr.io/google/osv-scanner@sha256:4f3b7e2c64b9d38a5febc5a7e4a3dfef1d1362f726dea7a2ef4762b46469fcd0

root=$(git rev-parse --show-toplevel)
out="$root/reports/vulnerabilities"
mkdir -p "$out"

echo "npm packages (package-lock.json)"
status=0
docker run --rm -v "$root/package-lock.json":/src/package-lock.json:ro "$OSV" \
  scan source --lockfile /src/package-lock.json --format json > "$out/npm.json" 2>"$out/npm.log" || status=$?
npx tsx "$root/scripts/security/summarise-osv.ts" "$out/npm.json" | tee "$out/npm-summary.txt"
# osv-scanner exits 1 when it finds vulnerabilities and 128 or more when it could not scan.
if [[ $status -ne 0 ]]; then
  echo "npm packages: osv-scanner exited $status. See $out/npm.json and $out/npm.log."
  exit 1
fi

image=${1:-}
if [[ -n "$image" ]]; then
  echo "Container image $image"
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  docker save "$image" -o "$work/image.tar"
  status=0
  docker run --rm -v "$work":/img:ro "$OSV" scan image --archive /img/image.tar --format json > "$out/image.json" 2>"$out/image.log" || status=$?
  if [[ $status -ge 128 ]]; then
    echo "The image could not be scanned (exit $status). See $out/image.log."
    exit 1
  fi
  npx tsx "$root/scripts/security/summarise-osv.ts" "$out/image.json" | tee "$out/image-summary.txt"
fi
