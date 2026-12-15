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

/**
 * The app the current history entry belongs to, or null on the dashboard's
 * own entries. In dashboard mode an open app gets a history entry at the
 * dashboard's URL, so Back minimizes it; the entry's state names the app.
 *
 * @returns {string | null}
 */
export const dashboardHistoryApp = () => {
    const app = window.history.state?.dashboard_app;
    return typeof app === 'string' && app !== '' ? app : null;
};
