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

-- Grows by one whenever what a team's directory lists may have changed, so
-- a reader can tell whether to read the list again.
ALTER TABLE `group` ADD COLUMN `directory_version` INTEGER NOT NULL DEFAULT 0;

-- Whether apps the team allows may manage its people.
ALTER TABLE `group` ADD COLUMN `apps_manage_enabled` INTEGER NOT NULL DEFAULT 0;
