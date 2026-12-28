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

-- A `share` row with `anyone` = 2 is a link that lets people without an account
-- add files to a folder; it shows them nothing in it. Like a link that needs no
-- account it has a `link_nonce`, and always an `expires_at`. This holds the
-- rest: what the owner set, and what has arrived. Sizes are in bytes. `files`
-- and `bytes` count every upload that finished, whatever became of the file.
CREATE TABLE IF NOT EXISTS `share_uploads` (
    `share_id` INTEGER PRIMARY KEY,
    `title` varchar(255) DEFAULT NULL,
    `max_file_size` bigint NOT NULL,
    `max_files` int NOT NULL,
    `max_total_size` bigint NOT NULL,
    `files` int NOT NULL DEFAULT 0,
    `bytes` bigint NOT NULL DEFAULT 0,
    FOREIGN KEY (`share_id`) REFERENCES `share` (`id`)
        ON DELETE CASCADE ON UPDATE CASCADE
);

-- One row for each upload through such a link, from its start until its file is
-- in the folder or its bytes are gone. While `claim` is null it holds a place
-- in the link's limits until `deadline` (epoch ms). A request that finishes the
-- upload sets `claim` in the transaction that adds the file to the counts, and
-- it alone may put the object in the folder or delete it. A row outlives its
-- link, with `share_id` null, until its object is settled.
CREATE TABLE IF NOT EXISTS `share_pending_uploads` (
    `upload_id` varchar(36) NOT NULL PRIMARY KEY,
    `share_id` INTEGER DEFAULT NULL,
    `size` bigint NOT NULL,
    `deadline` bigint NOT NULL,
    `claim` varchar(36) DEFAULT NULL,
    FOREIGN KEY (`share_id`) REFERENCES `share_uploads` (`share_id`)
        ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS `idx_share_pending_uploads_share`
    ON `share_pending_uploads` (`share_id`);
