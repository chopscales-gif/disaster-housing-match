#!/usr/bin/env bash
# Looks for credentials in every commit of this repository and in the files on
# disk that git would keep, with gitleaks. The scanner runs in a container with
# no network and the repository mounted read-only. Findings are printed with
# the secret itself redacted. Exit status 1 means something was found.
#
# Usage: bash scripts/security/scan-secrets.sh
set -euo pipefail

# gitleaks v8.30.1 (released 2026-03-21), pinned by the digest of its image index.
GITLEAKS=ghcr.io/gitleaks/gitleaks@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f

root=$(git rev-parse --show-toplevel)

echo "History: every commit"
docker run --rm --network none -v "$root":/repo:ro "$GITLEAKS" git /repo --redact --no-banner

# Files not yet committed: only those git tracks or would track (ignored files,
# such as node_modules and data/osrm, are left out).
echo "Working files: tracked and untracked, not ignored"
list=$(mktemp -d)
trap 'rm -rf "$list"' EXIT
git -C "$root" ls-files --cached --others --exclude-standard -z \
  | (cd "$root" && xargs -0 tar -cf "$list/files.tar" --)
mkdir "$list/files" && tar -xf "$list/files.tar" -C "$list/files"
docker run --rm --network none -v "$list/files":/files:ro "$GITLEAKS" dir /files --redact --no-banner
