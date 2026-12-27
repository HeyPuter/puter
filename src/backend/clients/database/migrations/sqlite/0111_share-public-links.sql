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

-- A link share (`anyone` = 1) comes in two kinds. With `link_nonce` NULL it is
-- for signed-in accounts. With it set, whoever holds the link's token opens the
-- item without an account, and signed-in accounts get nothing from the row. The
-- token is derived from the row's uid and this nonce, so it is never stored,
-- and a new nonce ends the old one. `expires_at` is epoch milliseconds, NULL
-- for a link that doesn't expire, and only set beside a nonce.
ALTER TABLE `share` ADD COLUMN `link_nonce` varchar(64) DEFAULT NULL;
ALTER TABLE `share` ADD COLUMN `expires_at` bigint DEFAULT NULL;
