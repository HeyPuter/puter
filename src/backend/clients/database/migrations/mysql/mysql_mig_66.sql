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

-- The limits and counts of links that take files, and their uploads. See
-- sqlite/0112_share-upload-links.sql. Idempotent via IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS `share_uploads` (
    `share_id` int unsigned NOT NULL,
    `title` varchar(255) DEFAULT NULL,
    `max_file_size` bigint NOT NULL,
    `max_files` int NOT NULL,
    `max_total_size` bigint NOT NULL,
    `files` int NOT NULL DEFAULT 0,
    `bytes` bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (`share_id`),
    CONSTRAINT `fk_share_uploads_share` FOREIGN KEY (`share_id`)
        REFERENCES `share` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `share_pending_uploads` (
    `upload_id` varchar(36) NOT NULL,
    `share_id` int unsigned DEFAULT NULL,
    `size` bigint NOT NULL,
    `deadline` bigint NOT NULL,
    `claim` varchar(36) DEFAULT NULL,
    PRIMARY KEY (`upload_id`),
    KEY `idx_share_pending_uploads_share` (`share_id`),
    CONSTRAINT `fk_share_pending_uploads_share` FOREIGN KEY (`share_id`)
        REFERENCES `share_uploads` (`share_id`)
        ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
