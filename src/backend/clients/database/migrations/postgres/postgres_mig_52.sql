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

-- File metadata and its search index. See
-- sqlite/0109_file-metadata-search.sql for the column rationale.
-- Idempotent via IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS fsentry_metadata (
    fsentry_id INTEGER PRIMARY KEY REFERENCES fsentries (id) ON DELETE CASCADE ON UPDATE CASCADE,
    custom TEXT DEFAULT NULL,
    embedded TEXT DEFAULT NULL,
    content_key VARCHAR(191) COLLATE "C" DEFAULT NULL,
    revision BIGINT NOT NULL DEFAULT 1,
    updated_by INTEGER DEFAULT NULL,
    updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS fsentry_search_libraries (
    user_id INTEGER PRIMARY KEY REFERENCES "user" (id) ON DELETE CASCADE ON UPDATE CASCADE,
    state VARCHAR(16) NOT NULL DEFAULT 'building',
    checked_at BIGINT DEFAULT NULL,
    created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS fsentry_search_docs (
    fsentry_id INTEGER PRIMARY KEY REFERENCES fsentries (id) ON DELETE CASCADE ON UPDATE CASCADE,
    user_id INTEGER NOT NULL,
    parent_id INTEGER DEFAULT NULL,
    is_dir BOOLEAN NOT NULL DEFAULT FALSE,
    kind VARCHAR(32) COLLATE "C" NOT NULL,
    modified BIGINT NOT NULL,
    size BIGINT NOT NULL DEFAULT 0,
    name_key VARCHAR(191) COLLATE "C" NOT NULL,
    words TEXT COLLATE "C" NOT NULL,
    revision BIGINT NOT NULL DEFAULT 0,
    digest VARCHAR(40) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fsentry_search_docs_modified
    ON fsentry_search_docs (user_id, modified, fsentry_id);
CREATE INDEX IF NOT EXISTS idx_fsentry_search_docs_name
    ON fsentry_search_docs (user_id, name_key, fsentry_id);
CREATE INDEX IF NOT EXISTS idx_fsentry_search_docs_size
    ON fsentry_search_docs (user_id, size, fsentry_id);

CREATE TABLE IF NOT EXISTS fsentry_search_terms (
    user_id INTEGER NOT NULL,
    field VARCHAR(64) COLLATE "C" NOT NULL,
    value VARCHAR(128) COLLATE "C" NOT NULL,
    fsentry_id INTEGER NOT NULL REFERENCES fsentries (id) ON DELETE CASCADE ON UPDATE CASCADE,
    label VARCHAR(2000) DEFAULT NULL,
    PRIMARY KEY (user_id, field, value, fsentry_id)
);

CREATE INDEX IF NOT EXISTS idx_fsentry_search_terms_entry
    ON fsentry_search_terms (fsentry_id, field, value);
