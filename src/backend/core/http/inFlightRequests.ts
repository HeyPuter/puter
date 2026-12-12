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

import type { Request, RequestHandler } from 'express';
import { isSystemActor, type Actor } from '../actor';
import { onResponseClose } from './onResponseClose';

const inFlight = new Set<Request>();

/** Routes named in one description; the rest are counted. */
const MAX_ROUTES_DESCRIBED = 8;

/** Registers each request until its response closes. */
export const trackInFlightRequests = (): RequestHandler => (req, res, next) => {
    inFlight.add(req);
    onResponseClose(res, () => inFlight.delete(req));
    next();
};

// The matched route pattern, never the URL: paths name users' files.
const routeLabel = (req: Request): string => {
    const path: unknown = (req as { route?: { path?: unknown } }).route?.path;
    return `${req.method} ${typeof path === 'string' ? path : '(no route)'}`;
};

// The account and app only: a token's own id stays out of the logs.
const actorLabel = (actor: Actor): string => {
    if (isSystemActor(actor)) return 'system';
    const account = actor.accessToken?.issuer ?? actor;
    const app = account.app ? `:${account.app.uid}` : '';
    let type = 'user';
    if (actor.accessToken) type = 'access-token';
    else if (actor.app) type = 'app-under-user';
    return `${type}:${account.user.uuid}${app}`;
};

/**
 * The requests in flight right now, grouped by route with the busiest first,
 * e.g. `3 in flight: GET /read x2, POST /fs/batchWrite (user:<uuid>)`. A route
 * with a single request names its actor. Empty when nothing is in flight.
 */
export const describeInFlightRequests = (): string => {
    if (inFlight.size === 0) return '';
    const byRoute = new Map<string, { count: number; first: Request }>();
    for (const req of inFlight) {
        const label = routeLabel(req);
        const group = byRoute.get(label);
        if (group) group.count++;
        else byRoute.set(label, { count: 1, first: req });
    }
    const groups = [...byRoute].sort(([, a], [, b]) => b.count - a.count);
    const described = groups
        .slice(0, MAX_ROUTES_DESCRIBED)
        .map(([label, { count, first }]) => {
            if (count > 1) return `${label} x${count}`;
            return first.actor
                ? `${label} (${actorLabel(first.actor)})`
                : label;
        });
    const omitted = groups.length - described.length;
    if (omitted > 0) described.push(`${omitted} more routes`);
    return `${inFlight.size} in flight: ${described.join(', ')}`;
};
