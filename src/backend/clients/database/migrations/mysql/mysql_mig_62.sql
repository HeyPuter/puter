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

-- Mirrors SQLite migration 0108: whether allowed apps may manage a team's
-- members, and the app a membership change was made through. Added through
-- `_puter_add_col`, so a replay does nothing.
CALL _puter_add_col('group', 'apps_manage_enabled', '`apps_manage_enabled` tinyint(1) NOT NULL DEFAULT 0');
CALL _puter_add_col('audit_team_membership', 'app_uid', '`app_uid` varchar(64) DEFAULT NULL');
