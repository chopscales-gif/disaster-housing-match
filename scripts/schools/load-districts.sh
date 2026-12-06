#!/usr/bin/env bash
# Loads Census TIGER/Line school district boundaries, which match the matching
# engine's school-district check (src/schools/README.md). TIGER/Line 2026 holds
# the districts for school year 2025-26, the same boundaries NCES publishes as
# EDGE SY 2025-26.
#
# Runs on this machine, from the repository:
#   bash scripts/schools/load-districts.sh <empty download directory> [state FIPS ...]
#
# With no state given it loads Utah (49). For each state it asks for all three
# kinds of district: unified, elementary and secondary. A state with no
# district of a kind has no file for it, and the Census Bureau answers 404;
# that kind is skipped and said so. Any other failure stops the load.
#
# Each file is downloaded from the Census Bureau into its own new directory
# under the one given, its SHA-256 recorded, unpacked there, copied into the
# database container and loaded into schema school_districts of the geocoder
# database. The geocoder's own tables are not touched. Loading a file twice
# is refused.
#
# Size: about 2 MB per state and kind.
set -euo pipefail

DOWNLOADS="${1:?an empty directory to download into}"
shift
[[ -d "$DOWNLOADS" && -z "$(ls -A "$DOWNLOADS")" ]] || { echo "$DOWNLOADS must be an existing, empty directory" >&2; exit 1; }
STATES=("$@")
[[ ${#STATES[@]} -gt 0 ]] || STATES=(49)
for fips in "${STATES[@]}"; do [[ "$fips" =~ ^[0-9]{2}$ ]] || { echo "State FIPS codes are two digits: $fips" >&2; exit 1; }; done
YEAR=2026
SCHOOL_YEAR="2025-26"
BASE="https://www2.census.gov/geo/tiger/TIGER$YEAR"
GEOCODER_DB="${GEOCODER_DB:-dlth_geocoder}"
psql_in() { docker compose exec -T db psql -v ON_ERROR_STOP=1 -q -At -U "${POSTGRES_USER:-dlth}" -d "$GEOCODER_DB" "$@"; }

psql_in <<'SQL'
CREATE SCHEMA IF NOT EXISTS school_districts;
CREATE TABLE IF NOT EXISTS school_districts.loads (
  file         text PRIMARY KEY,
  sha256       text NOT NULL,
  url          text NOT NULL,
  school_year  text NOT NULL,
  loaded_at    timestamptz NOT NULL DEFAULT now()
);
-- One row per district. GEOID is the state code and the district's NCES local
-- education agency number. A code ending 99997 or 99998 marks land the Census
-- Bureau places in no district ("School District Not Defined"); such rows are
-- kept as published and never named as a district (src/schools/districts.ts).
CREATE TABLE IF NOT EXISTS school_districts.districts (
  kind      text NOT NULL CHECK (kind IN ('unified', 'elementary', 'secondary')),
  geoid     text NOT NULL,
  statefp   text NOT NULL,
  name      text NOT NULL,
  lograde   text NOT NULL,
  higrade   text NOT NULL,
  the_geom  geometry(MultiPolygon, 4269) NOT NULL,
  file      text NOT NULL REFERENCES school_districts.loads (file),
  PRIMARY KEY (kind, geoid)
);
CREATE INDEX IF NOT EXISTS districts_geom ON school_districts.districts USING gist (the_geom);
SQL

loaded=0
load() {
  local kind="$1" fips="$2" lower label
  lower="$(echo "$kind" | tr '[:upper:]' '[:lower:]')"
  case "$kind" in UNSD) label=unified ;; ELSD) label=elementary ;; SCSD) label=secondary ;; esac
  local name="tl_${YEAR}_${fips}_${lower}"
  if [[ -n "$(psql_in -c "SELECT 1 FROM school_districts.loads WHERE file = '$name.zip'")" ]]; then
    echo "$name.zip is already loaded"; return
  fi
  local dir="$DOWNLOADS/$name"
  mkdir "$dir"
  local status
  status="$(curl -sS --proto '=https' -o "$dir/$name.zip" -w '%{http_code}' "$BASE/$kind/$name.zip")"
  if [[ "$status" == "404" ]]; then
    echo "State $fips has no $label districts in TIGER/Line $YEAR (no $name.zip)"; rm -rf "$dir"; return
  fi
  [[ "$status" == "200" ]] || { echo "The Census Bureau answered $status for $name.zip" >&2; exit 1; }
  local sha; sha="$(shasum -a 256 "$dir/$name.zip" | cut -d' ' -f1)"
  (cd "$dir" && unzip -q "$name.zip")
  [[ -f "$dir/$name.shp" ]] || { echo "$name.zip has no $name.shp" >&2; exit 1; }
  docker compose exec -T db rm -rf "/tmp/$name"
  docker compose cp "$dir" "db:/tmp/$name" > /dev/null
  local table="school_districts.staging_$lower"
  psql_in -c "DROP TABLE IF EXISTS $table"
  docker compose exec -T db sh -c "shp2pgsql -s 4269 -D /tmp/$name/$name.shp $table | psql -v ON_ERROR_STOP=1 -q -U ${POSTGRES_USER:-dlth} -d $GEOCODER_DB" > /dev/null
  psql_in -c "INSERT INTO school_districts.loads (file, sha256, url, school_year) VALUES ('$name.zip', '$sha', '$BASE/$kind/$name.zip', '$SCHOOL_YEAR')"
  psql_in -c "INSERT INTO school_districts.districts SELECT '$label', geoid, statefp, name, lograde, higrade, ST_Multi(geom), '$name.zip' FROM $table"
  psql_in -c "DROP TABLE $table"
  docker compose exec -T db rm -rf "/tmp/$name"
  loaded=$((loaded + 1))
  echo "Loaded $name.zip ($sha)"
}

for fips in "${STATES[@]}"; do
  for kind in UNSD ELSD SCSD; do load "$kind" "$fips"; done
done
psql_in -c "ANALYZE school_districts.districts"
echo "Done. Files loaded now: $loaded. Districts: $(psql_in -c 'SELECT count(*) FROM school_districts.districts')."
