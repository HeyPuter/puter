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

import type { Request, Response } from 'express';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import type { Actor } from '../actor.js';
import {
    describeInFlightRequests,
    trackInFlightRequests,
} from './inFlightRequests.js';

const open: EventEmitter[] = [];
afterEach(() => {
    for (const res of open.splice(0)) res.emit('close');
});

/** Puts a request in flight and returns the response that ends it. */
const begin = (init: {
    method: string;
    route?: string;
    actor?: Actor;
    extra?: Record<string, unknown>;
}): EventEmitter => {
    const res = new EventEmitter();
    open.push(res);
    const req = {
        method: init.method,
        ...(init.route ? { route: { path: init.route } } : {}),
        actor: init.actor,
        ...init.extra,
    };
    let continued = false;
    trackInFlightRequests()(
        req as unknown as Request,
        res as unknown as Response,
        () => {
            continued = true;
        },
    );
    expect(continued).toBe(true);
    return res;
};

const user = (uuid: string) => ({ user: { uuid } }) as unknown as Actor;

describe('in-flight requests', () => {
    it('describes nothing while no request is in flight', () => {
        expect(describeInFlightRequests()).toBe('');
    });

    it('groups by route, busiest first, and names the actor of a lone request', () => {
        begin({ method: 'POST', route: '/fs/batchWrite', actor: user('u-1') });
        begin({ method: 'GET', route: '/read', actor: user('u-2') });
        begin({ method: 'GET', route: '/read', actor: user('u-3') });
        begin({ method: 'GET' });

        expect(describeInFlightRequests()).toBe(
            '4 in flight: GET /read x2, POST /fs/batchWrite (user:u-1), GET (no route)',
        );
    });

    it('names the account and app behind a token, never the token', () => {
        const app = {
            user: { uuid: 'u-1' },
            app: { uid: 'app-1' },
        } as unknown as Actor;
        begin({ method: 'GET', route: '/a', actor: app });
        begin({
            method: 'GET',
            route: '/b',
            actor: {
                user: { uuid: 'u-1' },
                accessToken: {
                    uid: 'token-uid',
                    issuer: app,
                    authorized: user('u-9'),
                },
            } as unknown as Actor,
        });
        begin({
            method: 'GET',
            route: '/c',
            actor: { user: { uuid: 's' }, system: true } as unknown as Actor,
        });

        expect(describeInFlightRequests()).toBe(
            '3 in flight: GET /a (app-under-user:u-1:app-1), GET /b (access-token:u-1:app-1), GET /c (system)',
        );
    });

    it('forgets a request once its response closes', () => {
        const res = begin({ method: 'GET', route: '/read' });
        begin({ method: 'PUT', route: '/dav/*path' });

        res.emit('close');

        expect(describeInFlightRequests()).toBe('1 in flight: PUT /dav/*path');
    });

    it('reports the route pattern and nothing else about the request', () => {
        begin({
            method: 'PUT',
            route: '/dav/*path',
            extra: {
                url: '/dav/alice/Documents/secret.txt?auth_token=tok',
                originalUrl: '/dav/alice/Documents/secret.txt?auth_token=tok',
                path: '/dav/alice/Documents/secret.txt',
                headers: { authorization: 'Bearer tok' },
                body: { password: 'hunter2' },
            },
        });

        expect(describeInFlightRequests()).toBe('1 in flight: PUT /dav/*path');
    });

    it('counts the routes it leaves out', () => {
        for (let i = 0; i < 10; i++) {
            begin({ method: 'GET', route: `/route-${i}` });
        }

        const described = describeInFlightRequests();
        expect(described.startsWith('10 in flight: GET /route-0, ')).toBe(true);
        expect(described.endsWith('GET /route-7, 2 more routes')).toBe(true);
    });
});
