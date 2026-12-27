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

import { v4 as uuidv4 } from 'uuid';
import { describe, expect, it } from 'vitest';
import { FILE_OPENER_APP_NAMES, isReservedAppName } from './reservedAppNames';

describe('isReservedAppName', () => {
    it('reserves builtin app names, whatever the case', () => {
        for (const name of [
            'app-center',
            'App-Center',
            'APP-CENTER',
            'dev-center',
            'Dev-Center',
            'scim',
            'SCIM',
        ]) {
            expect(isReservedAppName(name)).toBe(true);
        }
    });

    it('reserves the names files are opened by', () => {
        for (const name of FILE_OPENER_APP_NAMES) {
            expect(isReservedAppName(name)).toBe(true);
            expect(isReservedAppName(name.toUpperCase())).toBe(true);
        }
    });

    it('reserves app-uid-shaped names, whatever the case', () => {
        const uid = `app-${uuidv4()}`;
        expect(isReservedAppName(uid)).toBe(true);
        expect(isReservedAppName(uid.toUpperCase())).toBe(true);
    });

    it('leaves ordinary names free, including near misses', () => {
        for (const name of [
            'my-app',
            'app-center-2',
            'my-app-center',
            'video-player',
            'pdf-editor',
            'appcenter',
            'app-not-a-uuid',
        ]) {
            expect(isReservedAppName(name)).toBe(false);
        }
    });
});
