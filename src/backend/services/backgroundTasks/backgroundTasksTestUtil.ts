/*
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */
import type { PuterServer } from '../../server.js';

/** By the clock that tasks wait by, which isn't always this process's. */
export const databaseNow = async ({
    clients: { db },
}: PuterServer): Promise<number> => {
    const [row] = await db.pread(`SELECT ${db.nowMsExpr()} AS \`ms\``, []);
    return Number(row!.ms);
};

/**
 * Lets `ms` go by for the queued tasks, of `kind` if given; without `ms`, as
 * long as each one still has to wait.
 */
export const passTaskTime = async (
    server: PuterServer,
    { kind, ms }: { kind?: string; ms?: number } = {},
): Promise<void> => {
    const { db } = server.clients;
    const now = await databaseNow(server);
    const rows = await db.pread('SELECT * FROM `background_tasks`', []);
    for (const row of rows) {
        if (kind !== undefined && row.kind !== kind) continue;
        const dueAt = Number(row.next_attempt_at);
        const passed = ms ?? Math.max(0, dueAt - now);
        const state = JSON.parse(String(row.state));
        if (state?.putOffSince) state.putOffSince -= passed;
        await db.write(
            'UPDATE `background_tasks` SET `next_attempt_at` = ?, `state` = ? ' +
                'WHERE `namespace` = ? AND `kind` = ? AND `subject` = ?',
            [
                ms === undefined ? 0 : dueAt - ms,
                state && JSON.stringify(state),
                row.namespace,
                row.kind,
                row.subject,
            ],
        );
    }
};
