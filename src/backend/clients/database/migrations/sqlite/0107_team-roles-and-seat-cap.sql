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

-- A member's role in a team: 'admin', or NULL for an ordinary member. The
-- team's owner is `group`.`owner_user_id`, whatever is here.
ALTER TABLE `jct_user_group` ADD COLUMN `role` TEXT DEFAULT NULL;

-- How many accounts a team may hold, when it isn't what its owner's plan gives.
ALTER TABLE `group` ADD COLUMN `seat_cap` INTEGER DEFAULT NULL;
