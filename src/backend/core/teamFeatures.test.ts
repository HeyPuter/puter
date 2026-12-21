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

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestServer } from '../testUtil.js';
import type { PuterServer } from '../server.js';
import {
    TEAM_FEATURES,
    teamFeatureOfDriver,
    teamFeatureOfRoute,
} from './teamFeatures.js';

describe('what each feature covers', () => {
    it('matches a driver by interface and method', () => {
        expect(teamFeatureOfDriver('puter-tts', 'anything')).toBe('ai');
        expect(teamFeatureOfDriver('puter-subdomains', 'create')).toBe(
            'hosting',
        );
        expect(teamFeatureOfDriver('puter-subdomains', 'select')).toBeNull();
        expect(teamFeatureOfDriver('puter-kvstore', 'get')).toBeNull();
        expect(teamFeatureOfDriver('constructor', 'all')).toBeNull();
    });

    it('matches a route by method and registered path', () => {
        expect(teamFeatureOfRoute('post', '/puterai/any/v9/thing')).toBe('ai');
        expect(teamFeatureOfRoute('get', '/puterai/chat/models')).toBeNull();
        expect(teamFeatureOfRoute('post', '/puteraitoo')).toBeNull();
        expect(teamFeatureOfRoute('post', '/custom-domains/')).toBe('hosting');
        expect(teamFeatureOfRoute('get', '/custom-domains')).toBeNull();
    });
});

describe('what is registered', () => {
    let server: PuterServer;

    beforeAll(async () => {
        server = await setupTestServer();
    });
    afterAll(() => server?.shutdown());

    /** A new interface fails this until it is put under a feature or here. */
    it('has every driver interface under a feature, or open on purpose', () => {
        const open = ['puter-apps', 'puter-kvstore', 'puter-notifications'];
        const unlisted = (
            server.controllers.drivers as unknown as {
                listInterfaces(): string[];
            }
        )
            .listInterfaces()
            .filter(
                (name) =>
                    !open.includes(name) &&
                    !Object.values(TEAM_FEATURES).some(
                        (scope) => 'drivers' in scope && name in scope.drivers,
                    ),
            );
        expect(unlisted).toEqual([]);
    });
});
