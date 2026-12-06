#!/usr/bin/env bash
# Writes the software bills of materials (CycloneDX 1.5 JSON) for this build:
#
#   reports/sbom/runtime.cdx.json   the packages the running system loads
#   reports/sbom/all.cdx.json       those plus the tools used to build and test it
#
# Both come from package-lock.json, so they list exactly what `npm ci` installs.
# The database image is not in them: scan-vulnerabilities.sh lists its
# packages when it scans it.
#
# Usage: bash scripts/security/sbom.sh
set -euo pipefail

root=$(git rev-parse --show-toplevel)
out="$root/reports/sbom"
mkdir -p "$out"
cd "$root"
npm sbom --sbom-format cyclonedx --omit dev > "$out/runtime.cdx.json"
npm sbom --sbom-format cyclonedx > "$out/all.cdx.json"
for f in runtime all; do
  node -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(`${process.argv[2]}: CycloneDX ${d.specVersion}, ${d.components.length} components`)' "$out/$f.cdx.json" "$f"
done
