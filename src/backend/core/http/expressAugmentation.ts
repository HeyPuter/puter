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

import type { Actor } from '../actor';
import type { StorageOpCounts } from '../storageOps';
import type { TeamPolicy, TeamStanding } from '../teams';
import type { ErrorRenderer, TokenSource } from './types';

/**
 * Global Express.Request augmentation for v2.
 *
 * Every field declared here is populated by _global_ middleware installed by
 * `PuterServer` (auth probe, body parser, etc.). Per-route fields stay local to
 * their handlers via `TypedRequest<O>` instead.
 *
 * This module is import-only — it has no runtime exports. Files that consume
 * the augmented `Request` should `import './expressAugmentation'` (or any file
 * that imports it transitively) so TypeScript loads the declaration.
 */

declare global {
    // eslint-disable-next-line @typescript-eslint/no-namespace
    namespace Express {
        interface Request {
            actor?: Actor;

            /** The raw token string, if one was presented and parsed. */
            token?: string;

            /**
             * Which request slot `token` came out of. Set alongside `token`;
             * routes that mint browser credentials gate on it.
             */
            tokenSource?: TokenSource;

            tokenAuthFailed?: boolean;

            /**
             * What `authenticate` threw while checking the token (a database
             * failure, say). The token may be fine; gates rethrow this instead
             * of answering 401.
             */
            tokenAuthError?: unknown;

            /**
             * Set when a token authenticated but its app is on the origin
             * blocklist, or is one the account's team doesn't allow (`team`).
             * The auth probe leaves `actor` unset; gates translate this into a
             * 403 `app_blocked` or `team_app_not_allowed`.
             */
            appBlocked?: { reason?: string; team?: boolean };

            /**
             * What this request has read of accounts' teams, by user id; no
             * `policy` until something asked for it.
             */
            teamLimits?: Map<
                number,
                TeamStanding & { policy?: TeamPolicy | null }
            >;

            requiresReauth?: {
                reason: 'session_revoked' | 'session_expired';
                auth_id?: string;
                /**
                 * Short-lived JWT proving the bearer was `auth_id`; the GUI
                 * echoes it on the next login to rebind.
                 */
                reauth_token?: string;
            };

            rawBody?: Buffer;

            /** User-agent, parsed from the header on first read. */
            ua?: {
                browser: { name?: string; version?: string; major?: string };
                os: { name?: string; version?: string };
                device: { vendor?: string; model?: string; type?: string };
            };

            /**
             * True when the request's Host is a custom domain (not one of the
             * configured Puter domains).
             */
            is_custom_domain?: boolean;

            /**
             * Coarse server-derived request fingerprint (IP + UA + accept
             * headers), populated by the global fingerprint middleware. Always
             * present; the same value the rate limiter keys on.
             */
            networkFingerprint?: string;

            /**
             * Client-supplied device fingerprint (ThumbmarkJS hash) from the
             * body or `x-puter-device-fingerprint` header, populated by the
             * global fingerprint middleware. Present only when the client sent
             * a well-shaped value; spoofable but stable per device across IPs.
             */
            deviceFingerprint?: string;

            /**
             * The client's TLS fingerprint, read from the header named by
             * `tlsFingerprintHeader`. Shared by every client on the same TLS
             * stack, so it identifies software, not a person.
             */
            tlsFingerprint?: string;

            /**
             * Signals the proxy in front of the server raised on this request,
             * read from the headers named by `requestSignalHeaders`. Empty when
             * there are none.
             */
            requestSignals?: readonly string[];

            /**
             * Parsed cookies, populated by the global `cookie-parser`
             * middleware.
             */
            cookies?: Record<string, string>;

            /**
             * Who this response's egress is billed to, when that isn't the
             * actor who made the request. Set by handlers that serve one
             * account's bytes to an unidentified caller — a hosted site's
             * visitor being the case that matters. Takes precedence over
             * `actor` in the egress middleware.
             */
            egressActor?: Actor;

            /**
             * Who a failure on this request is reported against when it has no
             * `actor`, such as a hosted site's owner for an anonymous visitor.
             * Read only by the error alarm.
             */
            alarmActor?: Actor;

            /**
             * Object-store requests made while serving this request, by class.
             * Tallied through `recordStorageOps` and billed when the response
             * ends.
             */
            storageOps?: StorageOpCounts;

            /** Set once the response has ended: bills what is tallied after. */
            billLateStorageOps?: () => void;

            /**
             * Uuid of the account this request was admitted for on the storage
             * reserve. Only that account's usage here may draw on it.
             */
            storageReserveUser?: string;
        }

        interface Locals {
            /**
             * Set by the route materializer when `RouteOptions.errorRenderer`
             * is declared; the terminal `errorHandler` reads it to render
             * errors in a vendor-compatible wire envelope instead of the
             * default Puter JSON shape.
             */
            errorRenderer?: ErrorRenderer;
        }
    }
}

export {};
