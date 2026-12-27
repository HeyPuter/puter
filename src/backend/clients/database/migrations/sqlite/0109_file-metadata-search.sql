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

-- File metadata and its search index. Mirrored by mysql_mig_63 and
-- postgres_mig_52.
--
-- `fsentry_metadata`: `custom` is JSON of values people set, null for one they
-- cleared; `embedded` is JSON read from the file whose ETag is `content_key`.
-- `fsentry_search_libraries`: owners whose files are indexed. `state` is
-- 'building' or 'ready'; `checked_at` is when the index was last compared with
-- `fsentries`.
-- `fsentry_search_docs`: one row per indexed file, holding no path, so moving a
-- folder rewrites nothing below it. `words` is every folded word of its name
-- and values, each between spaces. `revision` is the metadata revision it was
-- made from, `digest` a hash of the row and its terms.
-- `fsentry_search_terms`: folded field values, long ones as their start and a
-- hash; `label` is the value as written, where that differs.
--
-- `updated_at`, `checked_at` and `created_at` are epoch milliseconds,
-- `modified` epoch seconds like `fsentries.modified`.

CREATE TABLE IF NOT EXISTS `fsentry_metadata` (
    "fsentry_id" INTEGER NOT NULL PRIMARY KEY,
    "custom" TEXT DEFAULT NULL,
    "embedded" TEXT DEFAULT NULL,
    "content_key" TEXT DEFAULT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "updated_by" INTEGER DEFAULT NULL,
    "updated_at" INTEGER NOT NULL,
    FOREIGN KEY ("fsentry_id") REFERENCES `fsentries` ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS `fsentry_search_libraries` (
    "user_id" INTEGER NOT NULL PRIMARY KEY,
    "state" TEXT NOT NULL DEFAULT 'building',
    "checked_at" INTEGER DEFAULT NULL,
    "created_at" INTEGER NOT NULL,
    FOREIGN KEY ("user_id") REFERENCES `user` ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS `fsentry_search_docs` (
    "fsentry_id" INTEGER NOT NULL PRIMARY KEY,
    "user_id" INTEGER NOT NULL,
    "parent_id" INTEGER DEFAULT NULL,
    "is_dir" INTEGER NOT NULL DEFAULT 0,
    "kind" TEXT NOT NULL,
    "modified" INTEGER NOT NULL,
    "size" INTEGER NOT NULL DEFAULT 0,
    "name_key" TEXT NOT NULL,
    "words" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "digest" TEXT NOT NULL,
    FOREIGN KEY ("fsentry_id") REFERENCES `fsentries` ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS `idx_fsentry_search_docs_modified`
    ON `fsentry_search_docs` (`user_id`, `modified`, `fsentry_id`);
CREATE INDEX IF NOT EXISTS `idx_fsentry_search_docs_name`
    ON `fsentry_search_docs` (`user_id`, `name_key`, `fsentry_id`);
CREATE INDEX IF NOT EXISTS `idx_fsentry_search_docs_size`
    ON `fsentry_search_docs` (`user_id`, `size`, `fsentry_id`);

CREATE TABLE IF NOT EXISTS `fsentry_search_terms` (
    "user_id" INTEGER NOT NULL,
    "field" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "fsentry_id" INTEGER NOT NULL,
    "label" TEXT DEFAULT NULL,
    PRIMARY KEY ("user_id", "field", "value", "fsentry_id"),
    FOREIGN KEY ("fsentry_id") REFERENCES `fsentries` ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS `idx_fsentry_search_terms_entry`
    ON `fsentry_search_terms` (`fsentry_id`, `field`, `value`);
