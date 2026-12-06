-- Keeps the exact JSON text of each record beside the jsonb copy, and makes the
-- database check the checksum against it.
--
-- Until now the record was kept only as jsonb, which does not keep key order,
-- repeated keys or the spelling of a number, so the checksum could not be
-- recomputed from what was stored. With the text kept, anyone can recompute
-- it, and a row whose text and checksum disagree cannot be written.
--
-- This is the text intake wrote when the record arrived. It is not the bytes a
-- source put on the wire: intake is handed a record that has already been
-- read. A receiver that keeps the transport bytes does not exist yet.
ALTER TABLE raw_records
  ADD COLUMN payload_text text,
  -- The checksum is of the text, and the jsonb copy says the same as the text.
  ADD CONSTRAINT raw_records_payload_text_seal CHECK (
    payload_text IS NULL
    OR (payload_sha256 = encode(sha256(convert_to(payload_text, 'UTF8')), 'hex') AND payload_text::jsonb = payload)
  ),
  -- Every record written from now on carries its text, until it is purged.
  -- Rows written before this migration have no text and are left as they are
  -- (NOT VALID): the text they arrived as cannot be recovered from jsonb.
  ADD CONSTRAINT raw_records_payload_text_kept CHECK ((payload IS NULL) = (payload_text IS NULL)) NOT VALID;
