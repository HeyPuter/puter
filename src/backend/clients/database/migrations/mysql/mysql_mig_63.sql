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
-- sqlite/0109_file-metadata-search.sql for the column rationale. Text is
-- binary-collated, so one stored value is one term. Docs are keyed by owner
-- first, which stores each owner's together: a count reads all of them.
--
-- Idempotent via IF NOT EXISTS, with the indexes declared inline.

CREATE TABLE IF NOT EXISTS `fsentry_metadata` (
    `fsentry_id` int unsigned NOT NULL,
    `custom` mediumtext DEFAULT NULL,
    `embedded` mediumtext DEFAULT NULL,
    `content_key` varchar(191) DEFAULT NULL,
    `revision` bigint NOT NULL DEFAULT 1,
    `updated_by` int unsigned DEFAULT NULL,
    `updated_at` bigint NOT NULL,
    PRIMARY KEY (`fsentry_id`),
    CONSTRAINT `fk_fsentry_metadata_entry` FOREIGN KEY (`fsentry_id`)
        REFERENCES `fsentries` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `fsentry_search_libraries` (
    `user_id` int unsigned NOT NULL,
    `state` varchar(16) NOT NULL DEFAULT 'building',
    `checked_at` bigint DEFAULT NULL,
    `created_at` bigint NOT NULL,
    PRIMARY KEY (`user_id`),
    CONSTRAINT `fk_fsentry_search_libraries_user` FOREIGN KEY (`user_id`)
        REFERENCES `user` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `fsentry_search_docs` (
    `fsentry_id` int unsigned NOT NULL,
    `user_id` int unsigned NOT NULL,
    `parent_id` int unsigned DEFAULT NULL,
    `is_dir` tinyint(1) NOT NULL DEFAULT 0,
    `kind` varchar(32) NOT NULL,
    `modified` int unsigned NOT NULL,
    `size` bigint NOT NULL DEFAULT 0,
    `name_key` varchar(191) NOT NULL,
    `words` text NOT NULL,
    `revision` bigint NOT NULL DEFAULT 0,
    `digest` varchar(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    PRIMARY KEY (`user_id`, `fsentry_id`),
    UNIQUE KEY `idx_fsentry_search_docs_entry` (`fsentry_id`),
    KEY `idx_fsentry_search_docs_modified` (`user_id`, `modified`, `fsentry_id`),
    KEY `idx_fsentry_search_docs_name` (`user_id`, `name_key`, `fsentry_id`),
    KEY `idx_fsentry_search_docs_size` (`user_id`, `size`, `fsentry_id`),
    CONSTRAINT `fk_fsentry_search_docs_entry` FOREIGN KEY (`fsentry_id`)
        REFERENCES `fsentries` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `fsentry_search_terms` (
    `user_id` int unsigned NOT NULL,
    `field` varchar(64) NOT NULL,
    `value` varchar(128) NOT NULL,
    `fsentry_id` int unsigned NOT NULL,
    `label` varchar(2000) DEFAULT NULL,
    PRIMARY KEY (`user_id`, `field`, `value`, `fsentry_id`),
    KEY `idx_fsentry_search_terms_entry` (`fsentry_id`, `field`, `value`),
    CONSTRAINT `fk_fsentry_search_terms_entry` FOREIGN KEY (`fsentry_id`)
        REFERENCES `fsentries` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
