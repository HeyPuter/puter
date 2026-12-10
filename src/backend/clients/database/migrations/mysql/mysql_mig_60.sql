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

-- One row per unit of background work that is waiting or running. See
-- sqlite/0106_background_tasks.sql for the column rationale.
--
-- Idempotent via IF NOT EXISTS, with the index declared inline.

CREATE TABLE IF NOT EXISTS `background_tasks` (
    `namespace` varchar(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `kind` varchar(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `subject` varchar(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `payload` mediumtext,
    `state` mediumtext,
    `attempts` int NOT NULL DEFAULT 0,
    `next_attempt_at` bigint NOT NULL,
    `lease_until` bigint DEFAULT NULL,
    `lease_token` varchar(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
    `lease_owner` varchar(128) DEFAULT NULL,
    `last_error` varchar(1024) DEFAULT NULL,
    `created_at` bigint NOT NULL,
    `updated_at` bigint NOT NULL,
    PRIMARY KEY (`namespace`, `kind`, `subject`),
    KEY `idx_background_tasks_due` (`namespace`, `next_attempt_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
