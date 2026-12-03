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

-- One row per unit of background work that is waiting or running; a finished
-- task's row is deleted. Mirrored by mysql_mig_60 and postgres_mig_49.
--
-- (namespace, kind, subject) is the key, so asking for the same work twice
-- queues it once, and deployments sharing a database keep their tasks apart.
-- `payload` is the JSON the caller queued; `state` is JSON a run saved for the
-- next attempt. `next_attempt_at` and `lease_until` are epoch milliseconds by
-- the database's clock; `lease_token` fences every write after a claim.

CREATE TABLE IF NOT EXISTS `background_tasks` (
    "namespace" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "payload" TEXT DEFAULT NULL,
    "state" TEXT DEFAULT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" INTEGER NOT NULL,
    "lease_until" INTEGER DEFAULT NULL,
    "lease_token" TEXT DEFAULT NULL,
    "lease_owner" TEXT DEFAULT NULL,
    "last_error" TEXT DEFAULT NULL,
    "created_at" INTEGER NOT NULL,
    "updated_at" INTEGER NOT NULL,
    PRIMARY KEY ("namespace", "kind", "subject")
);

CREATE INDEX IF NOT EXISTS `idx_background_tasks_due`
    ON `background_tasks` (`namespace`, `next_attempt_at`);
