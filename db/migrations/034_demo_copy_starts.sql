-- The hosted demo (src/demo/server.ts) gives each visitor a copy of a made-up
-- disaster. So that one visitor cannot use up the day's copies for everyone,
-- each start is counted against a visitor: a hash of the address the request
-- came from, never the address itself. Only the database owner, which makes
-- the copies, reads or writes this. Nothing outside the demo uses it, and the
-- demo's nightly reset clears it with everything else.
CREATE TABLE demo_copy_starts (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  visitor  text NOT NULL CHECK (visitor ~ '^[0-9a-f]{16}$'),
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX demo_copy_starts_visitor ON demo_copy_starts (visitor, at);
REVOKE ALL ON demo_copy_starts FROM PUBLIC;
