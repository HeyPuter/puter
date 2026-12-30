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

-- `share`.`link_nonce` and `expires_at`. See sqlite/0111_share-public-links.sql
-- for what they mean. Guarded, so a second run after a failure is a no-op.

DROP PROCEDURE IF EXISTS _puter_add_share_public_links;
DELIMITER //
CREATE PROCEDURE _puter_add_share_public_links()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'share'
      AND COLUMN_NAME = 'link_nonce'
  ) THEN
    ALTER TABLE `share`
      ADD COLUMN `link_nonce` varchar(64) DEFAULT NULL,
      ALGORITHM=INSTANT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'share'
      AND COLUMN_NAME = 'expires_at'
  ) THEN
    ALTER TABLE `share`
      ADD COLUMN `expires_at` bigint DEFAULT NULL,
      ALGORITHM=INSTANT;
  END IF;
END//
DELIMITER ;

CALL _puter_add_share_public_links();
DROP PROCEDURE IF EXISTS _puter_add_share_public_links;
