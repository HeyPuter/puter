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

-- One row per unit of background work that is waiting or running. See
-- sqlite/0106_background_tasks.sql for the column rationale.
-- Idempotent via IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS background_tasks (
    namespace VARCHAR(128) NOT NULL,
    kind VARCHAR(128) NOT NULL,
    subject VARCHAR(191) NOT NULL,
    payload TEXT,
    state TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at BIGINT NOT NULL,
    lease_until BIGINT DEFAULT NULL,
    lease_token VARCHAR(64) DEFAULT NULL,
    lease_owner VARCHAR(128) DEFAULT NULL,
    last_error VARCHAR(1024) DEFAULT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (namespace, kind, subject)
);

CREATE INDEX IF NOT EXISTS idx_background_tasks_due
    ON background_tasks (namespace, next_attempt_at);
