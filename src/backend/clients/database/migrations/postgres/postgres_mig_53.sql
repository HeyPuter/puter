-- Copyright (C) 2024-present Puter Technologies Inc.
--
-- This file is part of Puter.
--
-- Puter is free software: you can redistribute it and/or modify
-- it under the terms of the GNU Affero General Public License as published
-- by the Free Software Foundation, either version 3 of the License, or
-- (at your option) any later version.
--
-- This program is distributed in the hope that it will be useful,
-- but WITHOUT ANY WARRANTY; without even the implied warranty of
-- MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
-- GNU Affero General Public License for more details.
--
-- You should have received a copy of the GNU Affero General Public License
-- along with this program.  If not, see <https://www.gnu.org/licenses/>.

-- Who wrote each stored version of a file, and what the earlier ones take up.
-- See sqlite/0110_file-version-authors.sql for the rationale. The user
-- constraint is found by column, not by name. Idempotent: a replay sees each
-- change already in place.

ALTER TABLE fsentry_versions
    ALTER COLUMN version_id TYPE VARCHAR(255) COLLATE "C";

CREATE UNIQUE INDEX IF NOT EXISTS idx_fsentry_versions_entry_version
    ON fsentry_versions (fsentry_id, version_id);

ALTER TABLE fsentry_versions
    ADD COLUMN IF NOT EXISTS owner_id integer,
    ADD COLUMN IF NOT EXISTS size bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS is_current boolean NOT NULL DEFAULT TRUE;

CREATE INDEX IF NOT EXISTS idx_fsentry_versions_owner
    ON fsentry_versions (owner_id, is_current, fsentry_id, size);

DO $$
DECLARE
  fk_name text;
BEGIN
  SELECT c.conname INTO fk_name
    FROM pg_constraint c
    JOIN pg_attribute a
      ON a.attrelid = c.conrelid
     AND a.attnum   = ANY (c.conkey)
   WHERE c.conrelid  = 'fsentry_versions'::regclass
     AND c.contype   = 'f'
     AND c.confrelid = '"user"'::regclass
     AND a.attname   = 'user_id'
     AND c.confdeltype <> 'n'
   LIMIT 1;

  IF fk_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE fsentry_versions DROP CONSTRAINT %I', fk_name);
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
      JOIN pg_attribute a
        ON a.attrelid = c.conrelid
       AND a.attnum   = ANY (c.conkey)
     WHERE c.conrelid  = 'fsentry_versions'::regclass
       AND c.contype   = 'f'
       AND c.confrelid = '"user"'::regclass
       AND a.attname   = 'user_id'
       AND c.confdeltype = 'n'
  ) THEN
    ALTER TABLE fsentry_versions ADD CONSTRAINT fsentry_versions_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES "user" (id)
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
