#!/usr/bin/env bash
# Loads Census TIGER/Line street data into the geocoder database.
#
# Runs INSIDE the database container:
#   docker compose exec -T db bash -s -- UT 49 035 < scripts/geocoder/load-tiger.sh
#
# Arguments:
#   1  state postal code, for example UT
#   2  state FIPS code, for example 49
#   3+ county FIPS codes to load, for example 035. Leave out to load every
#      county in the state.
#
# The SQL steps come from the geocoder's own loader (loader_generate_script),
# so table layout and indexes are exactly what the geocoder expects. This
# script adds what that loader leaves out: creating the database, limiting the
# load to chosen counties, stopping on the first error, and recording what was
# loaded.
#
# Size: all 29 Utah counties came to about 1.3 GB in the database.
#
# The TIGER year is whatever the installed geocoder package targets
# (tiger.loader_variables). Loading a state twice is refused.
set -euo pipefail

STATE="${1:?state postal code, for example UT}"
STATE_FIPS="${2:?state FIPS code, for example 49}"
shift 2
COUNTIES=("$@")

[[ "$STATE" =~ ^[A-Z]{2}$ ]] || { echo "state must be two capital letters" >&2; exit 1; }
[[ "$STATE_FIPS" =~ ^[0-9]{2}$ ]] || { echo "state FIPS must be two digits" >&2; exit 1; }
for c in "${COUNTIES[@]}"; do
  [[ "$c" =~ ^[0-9]{3}$ ]] || { echo "county FIPS must be three digits: $c" >&2; exit 1; }
done

export PGHOST=/var/run/postgresql
export PGUSER="${POSTGRES_USER:?}"
GEOCODER_DB="${GEOCODER_DB:-dlth_geocoder}"
STAGING=/gisdata
SQL="psql -v ON_ERROR_STOP=1 -q -At -d $GEOCODER_DB"

if [[ -z "$(psql -At -d postgres -c "SELECT 1 FROM pg_database WHERE datname = '$GEOCODER_DB'")" ]]; then
  psql -v ON_ERROR_STOP=1 -q -d postgres -c "CREATE DATABASE $GEOCODER_DB"
fi
$SQL <<SQL
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS fuzzystrmatch;
CREATE EXTENSION IF NOT EXISTS postgis_tiger_geocoder;
ALTER DATABASE $GEOCODER_DB SET search_path = "\$user", public, tiger;

-- What has been loaded, so every geocode can say which data it came from.
CREATE TABLE IF NOT EXISTS public.geocoder_loads (
  state        text NOT NULL,
  county_fips  text NOT NULL,
  tiger_year   integer NOT NULL,
  loaded_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (state, county_fips)
);

-- Our own loader profile: this container's paths, local socket, stop on error.
DELETE FROM tiger.loader_platform WHERE os = 'dlth';
INSERT INTO tiger.loader_platform (os, declare_sect, pgbin, wget, unzip_command, psql, path_sep, loader, environ_set_command, county_process_command)
SELECT 'dlth',
       E'TMPDIR="\${staging_fold}/temp/"\nUNZIPTOOL=unzip\nWGETTOOL=wget\nexport PGHOST=/var/run/postgresql\nexport PGUSER=$PGUSER\nexport PGDATABASE=$GEOCODER_DB\nPSQL="psql -v ON_ERROR_STOP=1 -q"\nSHP2PGSQL=shp2pgsql\ncd \${staging_fold}\n',
       pgbin, wget, unzip_command, psql, path_sep, loader, environ_set_command, county_process_command
  FROM tiger.loader_platform WHERE os = 'sh';

-- Census tracts, blocks and block groups are not used to place an address.
UPDATE tiger.loader_lookuptables SET load = false WHERE lookup_name IN ('tract', 'tabblock20', 'bg');
SQL

TIGER_YEAR="$($SQL -c "SELECT tiger_year FROM tiger.loader_variables")"

if [[ -n "$($SQL -c "SELECT 1 FROM public.geocoder_loads WHERE state = '$STATE' LIMIT 1")" ]]; then
  echo "$STATE is already loaded. Drop it first (tiger.drop_state_tables_generate_script) to reload." >&2
  exit 1
fi

mkdir -p "$STAGING/temp"
cd "$STAGING"

if [[ -z "$($SQL -c "SELECT to_regclass('tiger_data.county_all')")" ]]; then
  echo "Loading national state and county outlines (TIGER $TIGER_YEAR)"
  $SQL -c "SELECT tiger.loader_generate_nation_script('dlth')" > nation.sh
  bash -euo pipefail nation.sh > nation.log 2>&1 || { tail -20 nation.log >&2; exit 1; }
fi

if [[ ${#COUNTIES[@]} -eq 0 ]]; then
  mapfile -t COUNTIES < <($SQL -c "SELECT countyfp FROM tiger_data.county_all WHERE statefp = '$STATE_FIPS' ORDER BY 1")
fi
[[ ${#COUNTIES[@]} -gt 0 ]] || { echo "no counties found for state FIPS $STATE_FIPS" >&2; exit 1; }
for c in "${COUNTIES[@]}"; do
  [[ -n "$($SQL -c "SELECT 1 FROM tiger_data.county_all WHERE statefp = '$STATE_FIPS' AND countyfp = '$c'")" ]] \
    || { echo "county $STATE_FIPS$c is not in the Census county list" >&2; exit 1; }
done

echo "Loading $STATE counties: ${COUNTIES[*]}"
# The generated script fetches every county in the state. Keep only the county
# downloads that were asked for; the load steps take whatever files are present.
KEEP="$(IFS='|'; echo "${COUNTIES[*]}")"
$SQL -c "SELECT tiger.loader_generate_script(ARRAY['$STATE'], 'dlth')" \
  | awk -v prefix="tl_${TIGER_YEAR}_${STATE_FIPS}" -v keep="^(${KEEP})\$" '
      /wget/ && match($0, prefix "[0-9][0-9][0-9]_") {
        if (substr($0, RSTART + length(prefix), 3) !~ keep) next
      }
      { print }' > "state_$STATE.sh"
for c in "${COUNTIES[@]}"; do
  grep -q "tl_${TIGER_YEAR}_${STATE_FIPS}${c}_edges.zip" "state_$STATE.sh" \
    || { echo "the generated loader has no download for county $STATE_FIPS$c" >&2; exit 1; }
done
bash -euo pipefail "state_$STATE.sh" > "state_$STATE.log" 2>&1 || { tail -20 "state_$STATE.log" >&2; exit 1; }

$SQL -c "SELECT tiger.install_missing_indexes()" > /dev/null
$SQL -c "ANALYZE"
for c in "${COUNTIES[@]}"; do
  $SQL -c "INSERT INTO public.geocoder_loads (state, county_fips, tiger_year) VALUES ('$STATE', '$c', $TIGER_YEAR)"
done

# The downloaded files are no longer needed once loaded.
rm -rf "$STAGING"
echo "Loaded $STATE (${#COUNTIES[@]} counties), TIGER $TIGER_YEAR, into $GEOCODER_DB"
