# PostgreSQL 17 with PostGIS 3 from the PostgreSQL project's own package
# repository, on the official postgres image. Builds for both arm64 and amd64.
#
# Debian 13 (trixie): Debian 12's full support ended on 2026-07-11; it has
# long-term support only, to 2028-06-30 (debian.org/releases/bookworm).
# A scan of both (docs/security/README.md) found 782 known vulnerabilities
# here against 1,113 on Debian 12. Moving an existing database between them
# changes glibc, whose sort order text indexes depend on: restore it from a
# backup (scripts/backup) rather than starting the new image on the old data.
#
# The TIGER geocoder is a separate package since PostGIS 3.7. The postgis,
# wget and unzip packages are only needed to load Census TIGER files into the
# geocoder database (scripts/geocoder).
FROM postgres:17-trixie
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends \
      postgresql-17-postgis-3 \
      postgresql-17-postgis-tiger-geocoder \
      postgis wget unzip ca-certificates \
 && rm -rf /var/lib/apt/lists/*
