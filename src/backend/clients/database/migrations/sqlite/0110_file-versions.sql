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
-- What an `is_overwrite` one replaced is recorded with it. One row per version,
-- so recording it again changes nothing. A row goes with
-- its file, but outlives its author, who then reads as unknown.
-- Mirrored by mysql_mig_64 and postgres_mig_53.
--
-- `fsentry_versions` is older and stays as it is: nothing writes to it now, and
-- the rows an installation may still have in it carry no sizes.

CREATE TABLE IF NOT EXISTS `file_versions` (
    `id` INTEGER PRIMARY KEY,
    `fsentry_id` INTEGER NOT NULL,
    `version_id` varchar(1024) NOT NULL,
    `user_id` INTEGER DEFAULT NULL,
    `owner_id` INTEGER NOT NULL,
    `size` INTEGER NOT NULL,
    `is_current` tinyint(1) NOT NULL,
    `is_overwrite` tinyint(1) NOT NULL,
    `created_at` INTEGER NOT NULL,
    FOREIGN KEY (`fsentry_id`) REFERENCES `fsentries` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
    FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS `idx_file_versions_entry_version`
    ON `file_versions` (`fsentry_id`, `version_id`);
CREATE INDEX IF NOT EXISTS `idx_file_versions_current`
    ON `file_versions` (`fsentry_id`, `is_current`);
CREATE INDEX IF NOT EXISTS `idx_file_versions_owner`
    ON `file_versions` (`owner_id`, `is_current`, `fsentry_id`, `size`);
CREATE INDEX IF NOT EXISTS `idx_file_versions_user`
    ON `file_versions` (`user_id`);
