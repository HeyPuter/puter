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

-- Whether apps the deployment allows may manage the team's members, acting
-- for its owner or an admin. Off until the team's owner turns it on.
ALTER TABLE `group` ADD COLUMN `apps_manage_enabled` INTEGER NOT NULL DEFAULT 0;

-- The app a membership change was made through, when one was.
ALTER TABLE `audit_team_membership` ADD COLUMN `app_uid` TEXT DEFAULT NULL;
