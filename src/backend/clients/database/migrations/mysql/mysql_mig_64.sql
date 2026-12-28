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
-- See sqlite/0110_file-versions.sql for the rationale.
--
-- Idempotent via IF NOT EXISTS, with the indexes declared inline.

CREATE TABLE IF NOT EXISTS `file_versions` (
    `id` bigint NOT NULL AUTO_INCREMENT,
    `fsentry_id` int unsigned NOT NULL,
    `version_id` varchar(1024) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `user_id` int unsigned DEFAULT NULL,
    `owner_id` int unsigned NOT NULL,
    `size` bigint NOT NULL,
    `is_current` tinyint(1) NOT NULL,
    `is_overwrite` tinyint(1) NOT NULL,
    `created_at` bigint NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `idx_file_versions_entry_version` (`fsentry_id`, `version_id`),
    KEY `idx_file_versions_current` (`fsentry_id`, `is_current`),
    KEY `idx_file_versions_owner` (`owner_id`, `is_current`, `fsentry_id`, `size`),
    KEY `idx_file_versions_user` (`user_id`),
    CONSTRAINT `fk_file_versions_entry` FOREIGN KEY (`fsentry_id`)
        REFERENCES `fsentries` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `fk_file_versions_user` FOREIGN KEY (`user_id`)
        REFERENCES `user` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
