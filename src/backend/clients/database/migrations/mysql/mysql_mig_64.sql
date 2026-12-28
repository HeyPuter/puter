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
-- See sqlite/0110_file-version-authors.sql for the rationale. Nothing has written
-- to the table before this.
--
-- allow: a new collation and a new foreign key copy the table, and it has no rows.
--
-- Guarded procedure as mysql_mig_41: the user constraint is found by column,
-- and a replay sees each change already in place and does nothing.

DROP PROCEDURE IF EXISTS _puter_fsentry_versions_authors;

DELIMITER //
CREATE PROCEDURE _puter_fsentry_versions_authors()
BEGIN
  DECLARE fk_name VARCHAR(64) DEFAULT NULL;

  IF NOT EXISTS (
    SELECT 1
      FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA             = DATABASE()
       AND TABLE_NAME               = 'fsentry_versions'
       AND COLUMN_NAME              = 'version_id'
       AND CHARACTER_MAXIMUM_LENGTH = 255
       AND COLLATION_NAME           = 'utf8mb4_bin'
  ) THEN
    ALTER TABLE `fsentry_versions` MODIFY COLUMN `version_id`
      varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME   = 'fsentry_versions'
       AND INDEX_NAME   = 'idx_fsentry_versions_entry_version'
  ) THEN
    ALTER TABLE `fsentry_versions`
      ADD UNIQUE KEY `idx_fsentry_versions_entry_version` (`fsentry_id`, `version_id`),
      ALGORITHM=INPLACE, LOCK=NONE;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME   = 'fsentry_versions'
       AND COLUMN_NAME  = 'owner_id'
  ) THEN
    ALTER TABLE `fsentry_versions`
      ADD COLUMN `owner_id` int unsigned DEFAULT NULL,
      ADD COLUMN `size` bigint NOT NULL DEFAULT 0,
      ADD COLUMN `is_current` tinyint(1) NOT NULL DEFAULT 1;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME   = 'fsentry_versions'
       AND INDEX_NAME   = 'idx_fsentry_versions_owner'
  ) THEN
    ALTER TABLE `fsentry_versions`
      ADD KEY `idx_fsentry_versions_owner` (`owner_id`, `is_current`, `fsentry_id`, `size`),
      ALGORITHM=INPLACE, LOCK=NONE;
  END IF;

  -- A subquery, not SELECT ... INTO: no matching row yields NULL quietly.
  SET fk_name = (
    SELECT rc.CONSTRAINT_NAME
      FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS rc
      JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
        ON kcu.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA
       AND kcu.CONSTRAINT_NAME   = rc.CONSTRAINT_NAME
       AND kcu.TABLE_NAME        = rc.TABLE_NAME
     WHERE rc.CONSTRAINT_SCHEMA     = DATABASE()
       AND rc.TABLE_NAME            = 'fsentry_versions'
       AND rc.REFERENCED_TABLE_NAME = 'user'
       AND kcu.COLUMN_NAME          = 'user_id'
       AND rc.DELETE_RULE          <> 'SET NULL'
     LIMIT 1
  );

  IF fk_name IS NOT NULL THEN
    SET @s := CONCAT('ALTER TABLE `fsentry_versions` DROP FOREIGN KEY `', fk_name, '`, ALGORITHM=INPLACE, LOCK=NONE');
    PREPARE stmt FROM @s;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS rc
      JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
        ON kcu.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA
       AND kcu.CONSTRAINT_NAME   = rc.CONSTRAINT_NAME
       AND kcu.TABLE_NAME        = rc.TABLE_NAME
     WHERE rc.CONSTRAINT_SCHEMA     = DATABASE()
       AND rc.TABLE_NAME            = 'fsentry_versions'
       AND rc.REFERENCED_TABLE_NAME = 'user'
       AND kcu.COLUMN_NAME          = 'user_id'
       AND rc.DELETE_RULE           = 'SET NULL'
  ) THEN
    ALTER TABLE `fsentry_versions` ADD CONSTRAINT `fk_fsentry_versions_user`
      FOREIGN KEY (`user_id`) REFERENCES `user` (`id`)
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END//
DELIMITER ;

CALL _puter_fsentry_versions_authors();
DROP PROCEDURE IF EXISTS _puter_fsentry_versions_authors;
