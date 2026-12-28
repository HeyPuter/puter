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
-- The versions themselves live in object storage; `version_id` is the id it
-- gave one, compared byte for byte. The `size` of one that isn't the file's
-- current one counts towards the storage of `owner_id`, who the file belongs to.
-- One row per version, so recording it again changes nothing. A row goes with
-- its file, but outlives its author, who then reads as unknown.
-- Mirrored by mysql_mig_64 and postgres_mig_53.
--
-- SQLite cannot add a constraint, so the table is rebuilt as 0043 does.

PRAGMA foreign_keys = OFF;

CREATE TABLE `fsentry_versions_new` (
    `id` INTEGER PRIMARY KEY,
    `fsentry_id` INTEGER NOT NULL,
    `fsentry_uuid` char(36) NOT NULL,
    `version_id` varchar(255) NOT NULL,
    `user_id` INTEGER DEFAULT NULL,
    `message` mediumtext,
    `ts_epoch` INTEGER DEFAULT NULL,
    `owner_id` INTEGER DEFAULT NULL,
    `size` INTEGER NOT NULL DEFAULT 0,
    `is_current` tinyint(1) NOT NULL DEFAULT 1,
    FOREIGN KEY (`fsentry_id`) REFERENCES `fsentries` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
    FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
);

INSERT INTO `fsentry_versions_new`
    (`id`, `fsentry_id`, `fsentry_uuid`, `version_id`, `user_id`, `message`, `ts_epoch`)
SELECT `id`, `fsentry_id`, `fsentry_uuid`, `version_id`, `user_id`, `message`, `ts_epoch`
FROM `fsentry_versions`;

DROP TABLE `fsentry_versions`;
ALTER TABLE `fsentry_versions_new` RENAME TO `fsentry_versions`;

CREATE UNIQUE INDEX IF NOT EXISTS `idx_fsentry_versions_entry_version`
    ON `fsentry_versions` (`fsentry_id`, `version_id`);
CREATE INDEX IF NOT EXISTS `idx_fsentry_versions_fsentry_uuid`
    ON `fsentry_versions` (`fsentry_uuid`);
CREATE INDEX IF NOT EXISTS `idx_fsentry_versions_user_id`
    ON `fsentry_versions` (`user_id`);
CREATE INDEX IF NOT EXISTS `idx_fsentry_versions_owner`
    ON `fsentry_versions` (`owner_id`, `is_current`, `fsentry_id`, `size`);

PRAGMA foreign_keys = ON;
