#!/usr/bin/env bash
# Loads the Census outlines that HUD rent areas need beyond whole counties:
# towns (county subdivisions) in the six New England states, where HUD builds
# rent areas from towns, and places in Missouri, for the one county HUD splits
# by a city (src/intake/hud-fmr/boundaries.ts).
#
# Runs on this machine, from the repository:
#   bash scripts/fmr/load-boundaries.sh <empty download directory>
#
# Each file is downloaded from the Census Bureau into its own new directory
# under the one given, its SHA-256 recorded, unpacked there, copied into the
# database container and loaded into schema fmr_boundaries of the geocoder
# database. The geocoder's own tables are not touched. Loading a file twice
# is refused.
#
# Size: about 12 MB downloaded (TIGER/Line 2025).
set -euo pipefail

DOWNLOADS="${1:?an empty directory to download into}"
[[ -d "$DOWNLOADS" && -z "$(ls -A "$DOWNLOADS")" ]] || { echo "$DOWNLOADS must be an existing, empty directory" >&2; exit 1; }
YEAR=2025
BASE="https://www2.census.gov/geo/tiger/TIGER$YEAR"
GEOCODER_DB="${GEOCODER_DB:-dlth_geocoder}"
psql_in() { docker compose exec -T db psql -v ON_ERROR_STOP=1 -q -At -U "${POSTGRES_USER:-dlth}" -d "$GEOCODER_DB" "$@"; }

psql_in <<'SQL'
CREATE SCHEMA IF NOT EXISTS fmr_boundaries;
CREATE TABLE IF NOT EXISTS fmr_boundaries.loads (
  file        text PRIMARY KEY,
  sha256      text NOT NULL,
  url         text NOT NULL,
  loaded_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS fmr_boundaries.cousub (
  statefp   text NOT NULL,
  countyfp  text NOT NULL,
  cousubfp  text NOT NULL,
  name      text NOT NULL,
  the_geom  geometry(MultiPolygon, 4269) NOT NULL,
  file      text NOT NULL REFERENCES fmr_boundaries.loads (file),
  PRIMARY KEY (statefp, countyfp, cousubfp)
);
CREATE INDEX IF NOT EXISTS cousub_geom ON fmr_boundaries.cousub USING gist (the_geom);
CREATE TABLE IF NOT EXISTS fmr_boundaries.place (
  statefp   text NOT NULL,
  placefp   text NOT NULL,
  name      text NOT NULL,
  the_geom  geometry(MultiPolygon, 4269) NOT NULL,
  file      text NOT NULL REFERENCES fmr_boundaries.loads (file),
  PRIMARY KEY (statefp, placefp)
);
SQL

load() {
  local kind="$1" fips="$2" lower
  lower="$(echo "$kind" | tr '[:upper:]' '[:lower:]')"
  local name="tl_${YEAR}_${fips}_${lower}"
  if [[ -n "$(psql_in -c "SELECT 1 FROM fmr_boundaries.loads WHERE file = '$name.zip'")" ]]; then
    echo "$name.zip is already loaded"; return
  fi
  local dir="$DOWNLOADS/$name"
  mkdir "$dir"
  curl -fsS --proto '=https' -o "$dir/$name.zip" "$BASE/$kind/$name.zip"
  local sha; sha="$(shasum -a 256 "$dir/$name.zip" | cut -d' ' -f1)"
  (cd "$dir" && unzip -q "$name.zip")
  [[ -f "$dir/$name.shp" ]] || { echo "$name.zip has no $name.shp" >&2; exit 1; }
  docker compose exec -T db rm -rf "/tmp/$name"
  docker compose cp "$dir" "db:/tmp/$name" > /dev/null
  local table="fmr_boundaries.staging_$lower"
  psql_in -c "DROP TABLE IF EXISTS $table"
  docker compose exec -T db sh -c "shp2pgsql -s 4269 -D /tmp/$name/$name.shp $table | psql -v ON_ERROR_STOP=1 -q -U ${POSTGRES_USER:-dlth} -d $GEOCODER_DB" > /dev/null
  psql_in -c "INSERT INTO fmr_boundaries.loads (file, sha256, url) VALUES ('$name.zip', '$sha', '$BASE/$kind/$name.zip')"
  if [[ "$kind" == "COUSUB" ]]; then
    psql_in -c "INSERT INTO fmr_boundaries.cousub SELECT statefp, countyfp, cousubfp, name, ST_Multi(geom), '$name.zip' FROM $table"
  else
    psql_in -c "INSERT INTO fmr_boundaries.place SELECT statefp, placefp, name, ST_Multi(geom), '$name.zip' FROM $table"
  fi
  psql_in -c "DROP TABLE $table"
  docker compose exec -T db rm -rf "/tmp/$name"
  echo "Loaded $name.zip ($sha)"
}

# Connecticut, Maine, Massachusetts, New Hampshire, Rhode Island, Vermont.
for fips in 09 23 25 33 44 50; do load COUSUB "$fips"; done
# Missouri: Sullivan city, which HUD places in the St. Louis area apart from the rest of Crawford County.
load PLACE 29
psql_in -c "ANALYZE fmr_boundaries.cousub; ANALYZE fmr_boundaries.place"
echo "Done. Towns: $(psql_in -c 'SELECT count(*) FROM fmr_boundaries.cousub'), places: $(psql_in -c 'SELECT count(*) FROM fmr_boundaries.place')."
