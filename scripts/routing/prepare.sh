#!/usr/bin/env bash
# Prepares drive-time routing for Utah: downloads the OpenStreetMap Utah
# extract and builds OSRM's routing files from it, for the routing service in
# docker-compose.yml (docker compose --profile routing up -d routing).
#
# Runs on this machine, from the repository:
#   bash scripts/routing/prepare.sh
#
# Data: OpenStreetMap, (c) OpenStreetMap contributors, under the Open Database
# Licence (ODbL 1.0), as extracted by Geofabrik. Anything shown or published
# from it must say so. The download, its SHA-256 and its date are written to
# data/osrm/SOURCE.txt. data/osrm/ is not committed (about 1.5 GB).
#
# The routing engine is OSRM, pinned by digest below, release v26.11.0 of
# 2026-11-01. Profile: car (the engine's own car.lua). Algorithm: multi-level
# Dijkstra.
set -euo pipefail

IMAGE="ghcr.io/project-osrm/osrm-backend@sha256:e1929ae2818226284d7ef007329098a30851c11528ab3712bc9c8d68da78278b"
URL="https://download.geofabrik.de/north-america/us/utah/utah-latest.osm.pbf"
DIR="$(cd "$(dirname "$0")/../.." && pwd)/data/osrm"
mkdir -p "$DIR"
if [[ -f "$DIR/utah-latest.osrm.mldgr" ]]; then
  echo "Routing files already built in $DIR. Delete the folder to build again from a newer extract."; exit 0
fi
[[ -z "$(ls -A "$DIR")" ]] || { echo "$DIR holds files from an unfinished build. Empty it first." >&2; exit 1; }

echo "Downloading $URL"
# "latest" redirects to the dated file; that file is what is recorded. Redirects are followed over https only.
FINAL="$(curl -fsS --proto '=https' --proto-redir '=https' -L --max-redirs 3 -R -o "$DIR/utah-latest.osm.pbf" -D "$DIR/headers.txt" -w '%{url_effective}' "$URL")"
[[ "$FINAL" == https://download.geofabrik.de/* ]] || { echo "The download ended at $FINAL, not Geofabrik" >&2; exit 1; }
SIZE="$(wc -c < "$DIR/utah-latest.osm.pbf" | tr -d ' ')"
(( SIZE > 50000000 )) || { echo "The download is only $SIZE bytes; expected the Utah extract" >&2; exit 1; }
SHA="$(shasum -a 256 "$DIR/utah-latest.osm.pbf" | cut -d' ' -f1)"
MODIFIED="$(grep -i '^last-modified:' "$DIR/headers.txt" | tail -1 | cut -d' ' -f2- | tr -d '\r')"
rm "$DIR/headers.txt"
cat > "$DIR/SOURCE.txt" <<SRC
OpenStreetMap Utah extract, (c) OpenStreetMap contributors, ODbL 1.0, via Geofabrik
url: $FINAL (from $URL)
bytes: $SIZE
last-modified: $MODIFIED
sha256: $SHA
engine: $IMAGE (OSRM v26.11.0), profile car.lua, algorithm mld
built: $(date -u +%Y-%m-%dT%H:%M:%SZ)
SRC

run() { docker run --rm -v "$DIR:/data" "$IMAGE" "$@"; }
run osrm-extract -p /opt/car.lua /data/utah-latest.osm.pbf
run osrm-partition /data/utah-latest.osrm
run osrm-customize /data/utah-latest.osrm
echo "Built. $(du -sh "$DIR" | cut -f1) in $DIR. Start the service: docker compose --profile routing up -d routing"
cat "$DIR/SOURCE.txt"
