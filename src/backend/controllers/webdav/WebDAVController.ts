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

import { compare as bcryptCompare } from 'bcrypt';
import type { Request, Response } from 'express';
import { lookup as lookupMime } from 'mime-types';
import { posix as pathPosix } from 'node:path';
import { makeActor, type Actor } from '../../core/actor.js';
import { HttpError } from '../../core/http/HttpError.js';
import { pipeToResponse } from '../../core/http/pipeToResponse.js';
import {
    assertNotSuspended,
    assertTeam2fa,
    assertVerifiedAccount,
    isBuiltInAdmin,
} from '../../core/http/middleware/gates.js';
import {
    All,
    Controller,
    Copy,
    Delete,
    Get,
    Head,
    Lock,
    Mkcol,
    Move,
    Options,
    Propfind,
    Proppatch,
    Put,
    Unlock,
} from '../../core/http/decorators.js';
import { PREFLIGHT_MAX_AGE, type RouteOptions } from '../../core/http/types.js';
import { verify as verifyOtp } from '../../services/auth/OTPUtil.js';
import { expandTildePath } from '../../services/fs/resolveNode.js';
import { rootShowsHome } from '../../services/fs/rootListing.js';
import type { WriteResponse } from '../../services/fs/types.js';
import {
    maskEntryPath,
    maskPathForRequest,
    parseMaskedSharePath,
    resolveSharePath,
} from '../../services/fs/sharePathMask.js';
import { Context } from '../../core/context.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import {
    contextBoundStream,
    emitGuiItemEvent,
    type GuiItemEventName,
} from '../fs/legacyFsHelpers.js';
import { PuterController } from '../types.js';
import {
    createLock,
    deleteLock,
    extractLockToken,
    getBlockingLocks,
    getFileLocks,
    getLockIfValid,
    getLocksAt,
    parseLockTimeout,
    refreshLock,
    type ActiveLock,
    type LockInfo,
} from './locks.js';
import { preconditionsHold } from './preconditions.js';
import {
    DAV_AUTH_FAILURE_IP_LIMIT,
    DAV_AUTH_FAILURE_LIMIT,
    DAV_CONCURRENT,
    DAV_LIMIT,
} from '../fs/limits.js';
import {
    checkRateLimit,
    peekRateLimit,
} from '../../core/http/middleware/rateLimit.js';
import { assertActorHasCredits } from '../../services/metering/enforcement.js';
import { SignInRefusedError } from '../../services/auth/SignInService.js';
import type { UserRow } from '../../stores/user/UserStore.js';
import { runAfterResponse } from '../auth/webSession.js';
import { isCharsetMismatch } from '../../util/dbError.js';
import { isTemporaryPasswordExpired } from '../../util/temporaryPassword.js';
import type { ResolvedShare } from '../../services/share/ShareService.js';

const DAV_HEADERS = {
    DAV: '1, 2, ordered-collections',
    'MS-Author-Via': 'DAV',
};

const ALLOW_METHODS =
    'OPTIONS, GET, HEAD, POST, PUT, DELETE, COPY, MOVE, MKCOL, PROPFIND, PROPPATCH, LOCK, UNLOCK, TRACE';

// macOS creates these files; reject them to keep the FS clean.
const MACOS_JUNK_REGEX = /(?:^\.DS_Store$|^\._)/;

/**
 * Every DAV verb mounts on the same catch-all: on a DAV host the path _is_ the
 * resource, so there is nothing else to route on. `{*splat}` rather than plain
 * `*splat` because only the braced form also matches `/`, which is the first
 * collection a client PROPFINDs.
 */
const DAV_ROUTE = '/{*splat}';

/**
 * Everything the route table declares. The subdomain keeps DAV off every other
 * host, and both limits key on the network fingerprint because nothing has
 * authenticated yet when they run — which is the point of putting them here
 * rather than inside the handler. A DAV client sends credentials on every
 * request anyway, so there is no unauthenticated browsing phase that a per-user
 * key would protect.
 */
const DAV_ROUTE_OPTIONS: RouteOptions = {
    subdomain: 'dav',
    rateLimit: DAV_LIMIT,
    concurrent: DAV_CONCURRENT,
};

/** How many shared items the virtual share collections list. */
const SHARE_LISTING_CAP = 200;

/** What `#context` resolved for one request, handed to every verb handler. */
interface DavContext {
    actor: Actor;
    /** The real path being addressed, with `~` and any share mask resolved. */
    davPath: string;
    /** Lock token from `If:` / `Lock-Token:`, when the client sent one. */
    lockToken: string | null;
}

/**
 * WebDAV controller — full RFC 4918 surface on the `dav.*` subdomain.
 *
 * All FS operations go through v2's FSService + S3ObjectStore. Locking uses
 * Redis (see `./locks.ts`). ACL is enforced via ACLService before every
 * mutation and read.
 *
 * Auth: HTTP Basic → parse credentials → verify via AuthService + bcrypt (or
 * `-token` username for token-based auth). Falls back to the global authProbe's
 * `req.actor` if a session cookie is present.
 */
@Controller()
export class WebDAVController extends PuterController {
    // -- Routes ------------------------------------------------------
    //
    // One route per verb, every one of them the same catch-all. Declaration
    // order is registration order: HEAD before GET, because express falls a
    // HEAD request back onto a GET route when it meets one first, and `@All`
    // last, because it matches any method.
    //
    // `DAV_ROUTE_OPTIONS` is the whole declarative half of the chain. The
    // credential work happens in `#serve` instead, which is what keeps the
    // limits ahead of it: HTTP Basic means a bcrypt compare per request, and a
    // caller already over budget shouldn't get one.

    @Options(DAV_ROUTE, DAV_ROUTE_OPTIONS)
    options(req: Request, res: Response): Promise<void> {
        // Before the auth gate, and only for a real preflight — see
        // `answerPreflight`.
        if (answerPreflight(req, res)) return Promise.resolve();
        return this.#serve(req, res, () => this.#options(res));
    }

    // GET/HEAD/PUT/COPY move file content or duplicate it in the object store,
    // so they carry the plain credit gate, without the storage reserve the file
    // API admits on: DAV serves the same files over a metered host, and
    // leaving it out would make mounting the drive the way around enforcement.
    // The verbs that only describe or remove things stay open, as they do over
    // HTTP. HEAD is metered with GET because a client asking for headers is a
    // client about to fetch the body.
    //
    // `requireCredits` itself can't be used for this: it reads `req.actor`, and
    // on the DAV host nothing has authenticated by the time route options run.

    @Head(DAV_ROUTE, DAV_ROUTE_OPTIONS)
    head(req: Request, res: Response): Promise<void> {
        return this.#serve(req, res, (ctx) => this.#get(req, res, ctx, true), {
            credits: true,
        });
    }

    @Get(DAV_ROUTE, DAV_ROUTE_OPTIONS)
    get(req: Request, res: Response): Promise<void> {
        return this.#serve(req, res, (ctx) => this.#get(req, res, ctx, false), {
            credits: true,
        });
    }

    @Propfind(DAV_ROUTE, DAV_ROUTE_OPTIONS)
    propfind(req: Request, res: Response): Promise<void> {
        return this.#serve(req, res, (ctx) => this.#propfind(req, res, ctx));
    }

    @Proppatch(DAV_ROUTE, DAV_ROUTE_OPTIONS)
    proppatch(req: Request, res: Response): Promise<void> {
        return this.#serve(req, res, (ctx) => this.#proppatch(res, ctx));
    }

    @Mkcol(DAV_ROUTE, DAV_ROUTE_OPTIONS)
    mkcol(req: Request, res: Response): Promise<void> {
        return this.#serve(req, res, (ctx) => this.#mkcol(req, res, ctx));
    }

    @Put(DAV_ROUTE, DAV_ROUTE_OPTIONS)
    put(req: Request, res: Response): Promise<void> {
        return this.#serve(req, res, (ctx) => this.#put(req, res, ctx), {
            credits: true,
        });
    }

    @Delete(DAV_ROUTE, DAV_ROUTE_OPTIONS)
    delete(req: Request, res: Response): Promise<void> {
        return this.#serve(req, res, (ctx) => this.#delete(req, res, ctx));
    }

    @Copy(DAV_ROUTE, DAV_ROUTE_OPTIONS)
    copy(req: Request, res: Response): Promise<void> {
        return this.#serve(
            req,
            res,
            (ctx) => this.#transfer('copy', req, res, ctx),
            { credits: true },
        );
    }

    @Move(DAV_ROUTE, DAV_ROUTE_OPTIONS)
    move(req: Request, res: Response): Promise<void> {
        return this.#serve(req, res, (ctx) =>
            this.#transfer('move', req, res, ctx),
        );
    }

    @Lock(DAV_ROUTE, DAV_ROUTE_OPTIONS)
    lock(req: Request, res: Response): Promise<void> {
        return this.#serve(req, res, (ctx) => this.#lock(req, res, ctx));
    }

    @Unlock(DAV_ROUTE, DAV_ROUTE_OPTIONS)
    unlock(req: Request, res: Response): Promise<void> {
        return this.#serve(req, res, (ctx) => this.#unlock(req, res, ctx));
    }

    /** POST, TRACE, an extension verb we don't implement. */
    @All(DAV_ROUTE, DAV_ROUTE_OPTIONS)
    unsupported(req: Request, res: Response): Promise<void> {
        return this.#serve(req, res, () => {
            res.status(405)
                .set('Allow', ALLOW_METHODS)
                .send('Method Not Allowed');
        });
    }

    // -- Request plumbing ---------------------------------------------

    /**
     * Authenticate, gate, resolve the target path, and run `handler` — or
     * answer the request instead when any of that fails. A thrown `HttpError`
     * becomes the plain-text reply a DAV client reads; nothing calls `next`,
     * because a request that gets here is ours to answer.
     */
    async #serve(
        req: Request,
        res: Response,
        handler: (ctx: DavContext) => void | Promise<void>,
        opts: { credits?: boolean } = {},
    ): Promise<void> {
        try {
            const ctx = await this.#context(req, res, opts);
            if (!ctx) return; // 401 already sent
            await handler(ctx);
        } catch (err) {
            sendDavError(res, err);
        }
    }

    /** The actor, path and lock token for one request; null once 401'd. */
    async #context(
        req: Request,
        res: Response,
        opts: { credits?: boolean },
    ): Promise<DavContext | null> {
        const actor = await this.#resolveActor(req, res);
        if (!actor) return null;

        // The same suspension + pending-verification gates every other
        // authenticated route gets from `requireAuthGate` /
        // `requireVerifiedAccount`. DAV authenticates itself rather than
        // through the auth probe, so that middleware is never in its chain —
        // without these calls a suspended account (or one still pending email /
        // phone / card verification) could read, write, and delete its entire
        // filesystem over the `dav` subdomain, bypassing the gates.
        assertNotSuspended(actor.user);
        assertVerifiedAccount(actor.user);
        await assertTeam2fa(actor.user, this.stores.team);

        // The actor was absent when the auth probe ran, so anything that reads
        // it off the request or the context — shared-path masking, egress
        // metering, which bills the `dav` host — is blind until it's published
        // here.
        req.actor = actor;
        if (Context.current()) Context.set('actor', actor);

        if (opts.credits) {
            await assertActorHasCredits(
                this.services.metering,
                actor,
                this.config,
            );
        }

        // Expand `~`/`~/...` against the authenticated actor's username.
        // WebDAV doesn't standardize `~`, but some clients do — and the
        // pre-existing behaviour silently expanded it via the FS store.
        const davPath = withoutTrailingSlash(
            await resolveSharePath(
                this.stores.fsEntry,
                actor,
                expandTildePath(
                    decodeURIComponent(req.path),
                    actor.user.username,
                ),
            ),
        );

        return {
            actor,
            davPath,
            lockToken: extractLockToken(
                (req.headers['if'] as string | undefined) ??
                    (req.headers['lock-token'] as string | undefined),
            ),
        };
    }

    // -- Auth ---------------------------------------------------------

    /**
     * The failure buckets for one attempt. `account` is null on the `-token`
     * path, which has no account to bucket on — a shared bucket across every
     * user's tokens would let bad tokens lock out good ones — so those attempts
     * are held by the per-IP backstop alone. Otherwise it's the username as
     * presented, lowercased: a bucket per spelling would hand an attacker one
     * per casing.
     */
    #authFailureKeys(req: Request, account: string | null): string[] {
        const ip = req.ip || req.socket?.remoteAddress || 'unknown';
        const keys = [`${DAV_AUTH_FAILURE_IP_LIMIT.scope}:${ip}`];
        if (account !== null) {
            keys.unshift(
                `${DAV_AUTH_FAILURE_LIMIT.scope}:${account.toLowerCase()}`,
            );
        }
        return keys;
    }

    #authFailureSpec(key: string) {
        return key.startsWith(`${DAV_AUTH_FAILURE_IP_LIMIT.scope}:`)
            ? DAV_AUTH_FAILURE_IP_LIMIT
            : DAV_AUTH_FAILURE_LIMIT;
    }

    /**
     * Refuse before the credential work when a failure bucket is spent. Peeked
     * rather than spent, so an honest client — which resends its credentials on
     * every request — never draws the budget down.
     */
    async #assertAuthAttemptsRemain(
        req: Request,
        account: string | null,
    ): Promise<void> {
        const results = await Promise.all(
            this.#authFailureKeys(req, account).map((key) => {
                const spec = this.#authFailureSpec(key);
                return peekRateLimit(key, spec.limit, spec.window);
            }),
        );
        if (results.every(Boolean)) return;
        throw new HttpError(429, 'Too many failed authentication attempts');
    }

    /** Charge one failed verification to every bucket that holds this attempt. */
    async #recordAuthFailure(
        req: Request,
        account: string | null,
    ): Promise<void> {
        await Promise.all(
            this.#authFailureKeys(req, account).map((key) => {
                const spec = this.#authFailureSpec(key);
                return checkRateLimit(key, spec.limit, spec.window);
            }),
        );
    }

    async #resolveActor(req: Request, res: Response): Promise<Actor | null> {
        // If the global authProbe already resolved an actor, use it.
        if (req.actor?.user) return req.actor;

        // Parse HTTP Basic
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Basic ')) {
            res.status(401)
                .set({
                    'WWW-Authenticate': 'Basic realm="WebDAV"',
                    ...DAV_HEADERS,
                })
                .send('Authentication required');
            return null;
        }

        const decoded = Buffer.from(authHeader.slice(6), 'base64').toString(
            'utf-8',
        );
        const colonIdx = decoded.indexOf(':');
        if (colonIdx < 0) {
            res.status(401)
                .set('WWW-Authenticate', 'Basic realm="WebDAV"')
                .send('Invalid credentials');
            return null;
        }
        const username = decoded.slice(0, colonIdx);
        const password = decoded.slice(colonIdx + 1);
        const isTokenAuth = username === '-token';
        const failureAccount = isTokenAuth ? null : username;

        // Ahead of the verification, so a spent budget never buys a bcrypt
        // round. Throws 429; `#serve` turns that into the client's reply.
        await this.#assertAuthAttemptsRemain(req, failureAccount);

        // `-token` username: password IS the auth token
        if (isTokenAuth) {
            const actor =
                await this.services.auth.authenticateFromToken(password);
            if (!actor) {
                await this.#recordAuthFailure(req, failureAccount);
                res.status(401)
                    .set('WWW-Authenticate', 'Basic realm="WebDAV"')
                    .send('Invalid token');
                return null;
            }
            return actor;
        }

        // Regular username + password (with optional 6-digit OTP suffix)
        const user = await this.stores.user.getByUsername(username);
        if (!user || !user.password) {
            await this.#recordAuthFailure(req, failureAccount);
            res.status(401)
                .set('WWW-Authenticate', 'Basic realm="WebDAV"')
                .send('Invalid credentials');
            return null;
        }

        // Ahead of the compare, so the answer is the same for every password.
        if (this.config.davAdminTokenOnly && isBuiltInAdmin(user.username)) {
            this.services.signIn.logRefusedPassword(req, user, 'webdav');
            await this.#recordAuthFailure(req, null);
            throw new HttpError(
                403,
                'Password sign-in is turned off for this account on WebDAV. Sign in with an access token.',
                { legacyCode: 'forbidden' },
            );
        }

        // If 2FA is enabled the password MUST be suffixed with the 6-digit
        // TOTP code — HTTP Basic has no channel for a second factor. One too
        // short to hold both leaves an empty password, which never matches.
        const otpEnabled = Boolean(user.otp_enabled);
        const basePassword = otpEnabled ? password.slice(0, -6) : password;
        const [baseOk, client] = await Promise.all([
            basePassword ? bcryptCompare(basePassword, user.password) : false,
            this.services.signIn.passwordClientState(req, user),
        ]);

        // An address with no sign-in in the last day is held by the
        // wrong-password budgets before anything the password decides, so a
        // spent budget answers every password alike.
        const attempt = client.recent
            ? null
            : await this.#reservePasswordAttempt(user, client.known);
        if (attempt?.locked) {
            void attempt.release();
            this.services.signIn.logLockedPassword(req, user, 'webdav', baseOk);
            // The address's bucket only: the account's would let refused
            // sign-ins block the addresses the lock exempts.
            await this.#recordAuthFailure(req, null);
            throw passwordLockedError();
        }

        // A right password then has its code checked in the account's
        // wrong-code budget, which answers 429 once spent, as `/login` does.
        // Clients send the same code with every request, so a code that
        // passed is taken again for a short while.
        let codeOk = !otpEnabled;
        if (otpEnabled && baseOk) {
            const code = password.slice(-6);
            try {
                codeOk = await this.services.signIn.checkSecondFactor(
                    user,
                    () =>
                        typeof user.otp_secret === 'string' &&
                        verifyOtp(user.username, user.otp_secret, code),
                    { repeatable: code },
                );
            } catch (e) {
                void attempt?.release();
                throw e;
            }
        }
        const passwordOk = baseOk && codeOk;

        if (!passwordOk) {
            await Promise.all([
                this.#recordAuthFailure(req, failureAccount),
                baseOk
                    ? attempt?.release()
                    : this.#chargeWrongPassword(req, user, attempt),
            ]);
            res.status(401)
                .set('WWW-Authenticate', 'Basic realm="WebDAV"')
                .send('Invalid credentials');
            return null;
        }
        // A right password spends nothing.
        void attempt?.release();

        // An administrator-issued temporary password that was never replaced
        // dies here as it does at /login, rather than living on over DAV.
        if (isTemporaryPasswordExpired(user)) {
            res.status(401)
                .set('WWW-Authenticate', 'Basic realm="WebDAV"')
                .send('Temporary password expired');
            return null;
        }

        if (client.recent) await this.#checkContinued(req, user);
        const signedIn = client.recent
            ? user
            : await this.#signIn(req, res, user, basePassword, client.known);

        // The same row→actor mapping the cookie / `-token` paths use, so the
        // gates in #context see every flag (requires_password_change,
        // otp_enabled, the verification flags) rather than a hand-picked few.
        return this.services.auth.buildPasswordActor(signedIn);
    }

    /** Counted like {@link #signIn}'s refusals, so a retrying client stops. */
    async #checkContinued(req: Request, user: UserRow): Promise<void> {
        try {
            await this.services.signIn.checkContinued(user);
        } catch (e) {
            if (e instanceof SignInRefusedError) {
                await this.#recordAuthFailure(req, user.username);
            }
            throw e;
        }
    }

    /**
     * The sign-in decisions /login makes, for a password that verified from an
     * address with no sign-in to the account in the last day. A DAV client
     * can't take an interactive step, so a verification gate that is pending,
     * or that the sign-in sets, refuses it.
     */
    async #signIn(
        req: Request,
        res: Response,
        user: UserRow,
        password: string,
        known: boolean,
    ): Promise<UserRow> {
        this.#assertUsable(user);
        const device = Promise.resolve({ known, anyRecorded: true });
        const afterResponse = (task: () => Promise<void>) =>
            runAfterResponse(res, task);
        const credentialCheck = this.services.signIn.prepareCredentialCheck(
            req,
            user,
            password,
        );
        if (credentialCheck) afterResponse(credentialCheck);

        let signedIn: UserRow;
        try {
            ({ user: signedIn } = await this.services.signIn.signIn({
                req,
                user,
                method: 'webdav',
                device,
                afterResponse,
            }));
        } catch (e) {
            // Counted like a wrong password, so a client retrying a refused
            // sign-in stops at the failure limit.
            if (e instanceof SignInRefusedError) {
                await this.#recordAuthFailure(req, user.username);
            }
            throw e;
        }
        this.#assertUsable(signedIn);
        await this.services.signIn.rememberPasswordClient(req, signedIn);
        return signedIn;
    }

    /** A slot in the account's WebDAV wrong-password budget for this address. */
    #reservePasswordAttempt(user: UserRow, known: boolean) {
        return this.services.signIn.reservePasswordAttempt(
            user,
            Promise.resolve({ known, anyRecorded: true }),
            'webdav',
        );
    }

    /**
     * A wrong password spends the account's WebDAV budget. The kept reservation
     * is that budget's regional charge; an address that signed in within the
     * day reserves here, having skipped the lock check.
     */
    async #chargeWrongPassword(
        req: Request,
        user: UserRow,
        attempt: { locked: boolean } | null,
    ): Promise<void> {
        if (!attempt) await this.#reservePasswordAttempt(user, true);
        await this.services.signIn.recordPasswordFailure(req, user, 'webdav');
    }

    #assertUsable(user: UserRow): void {
        const { user: actorUser } = this.services.auth.buildPasswordActor(user);
        assertNotSuspended(actorUser);
        assertVerifiedAccount(actorUser);
    }

    // -- OPTIONS ------------------------------------------------------

    #options(res: Response): void {
        res.status(200)
            .set({
                Allow: ALLOW_METHODS,
                ...DAV_HEADERS,
                'Accept-Ranges': 'bytes',
                'Content-Type': 'text/plain; charset=utf-8',
                'Cache-Control': 'no-cache',
            })
            .send('');
    }

    // -- GET / HEAD --------------------------------------------------

    async #get(
        req: Request,
        res: Response,
        { actor, davPath }: DavContext,
        headOnly: boolean,
    ): Promise<void> {
        const entry = await this.stores.fsEntry.getEntryByPath(davPath);
        if (!entry) throw davNotFound();
        // Authorized before the directory check, so a caller who can't see
        // the entry can't learn that it is one.
        await this.#assertAccess(actor, entry.path, 'read');
        if (entry.isDir)
            throw new HttpError(400, 'Cannot GET a directory', {
                legacyCode: 'bad_request',
            });

        const modified = entry.modified ?? entry.created ?? 0;
        const etag = entryEtag(entry.uuid, modified);
        const size = entry.size ?? 0;

        res.set({
            'Accept-Ranges': 'bytes',
            'Content-Length': String(size),
            'Last-Modified': entryDate(modified).toUTCString(),
            ETag: etag,
        });

        if (headOnly) {
            res.status(200).end();
            return;
        }

        const rangeHeader = req.headers.range;
        const result = await this.services.fs.readContent(entry, {
            range: rangeHeader,
            announce: true,
        });
        if (result.contentType) res.set('Content-Type', result.contentType);
        if (result.contentRange) {
            res.status(206).set({
                'Content-Range': result.contentRange,
                'Content-Length': String(result.contentLength ?? 0),
            });
        }
        await pipeToResponse(result.body, res);
    }

    // -- PROPFIND ----------------------------------------------------

    async #propfind(
        req: Request,
        res: Response,
        { actor, davPath }: DavContext,
    ): Promise<void> {
        const depth = req.headers.depth ?? '1';

        if (davPath === '/') {
            await this.#assertAccess(actor, davPath, 'read');
            this.#sendMultistatus(res, await this.#rootPropfind(actor, depth));
            return;
        }

        const entry = await this.stores.fsEntry.getEntryByPath(davPath);

        // The two levels a share mask invents — `/<owner>` and
        // `/<owner>/<uuid>` — have no entry behind them, so they answer as
        // virtual collections. Tried before the ACL check because `/<owner>`
        // _is_ a real path (the owner's home directory) that the recipient
        // can't read: a 403 there would hide every share they do have.
        const virtual =
            (await this.#shareOwnerPropfind(actor, davPath, entry, depth)) ??
            (entry
                ? null
                : await this.#shareRootParentPropfind(actor, davPath, depth));
        if (virtual) {
            this.#sendMultistatus(res, virtual);
            return;
        }

        if (!entry) throw davNotFound();

        const [activeLocks] = await Promise.all([
            this.#lockDiscovery(actor, entry, davPath),
            this.#assertAccess(actor, entry.path, 'read'),
        ]);

        // `davPath` is the resolved real path; the href has to be the masked
        // one, like every child below it, or the self-entry names the owner's
        // real folder.
        const responses = [
            propfindEntry(
                maskEntryPath(entry),
                entry,
                entry.isDir,
                activeLocks,
            ),
        ];

        if (depth === '0' || !entry.isDir) {
            this.#sendMultistatus(res, responses);
            return;
        }

        const toXml = (children: FSEntry[]) =>
            children
                .map((child) =>
                    propfindEntry(maskEntryPath(child), child, child.isDir),
                )
                .join('\n');
        const pages = this.services.fs.listDirectoryPages(entry.uuid);
        const first = await pages.next();
        if (!first.done && first.value.length > 0)
            responses.push(toXml(first.value));
        const second = await pages.next();
        if (second.done) {
            this.#sendMultistatus(res, responses);
            return;
        }

        // Past one page the listing streams, so a large folder isn't held in
        // memory whole. A failure partway cuts the response off.
        const secondPage = second.value;
        async function* body() {
            yield `${MULTISTATUS_OPEN}${responses.join('\n')}`;
            yield `\n${toXml(secondPage)}`;
            for await (const page of pages)
                if (page.length > 0) yield `\n${toXml(page)}`;
            yield MULTISTATUS_CLOSE;
        }
        res.status(207).set({
            'Content-Type': 'application/xml; charset=utf-8',
        });
        await pipeToResponse(contextBoundStream(body()), res);
    }

    /**
     * The root collection: the caller's own home directory, plus one collection
     * per person who has shared something with them. A scoped access token sees
     * the home only when it can read it.
     *
     * A share is addressed `/<owner>/<uuid>/<name>`, where the uuid stands in
     * for the folder the owner keeps it in. Only the `<owner>` segment is a
     * child of the root, so without this level nothing shared is reachable from
     * a mount at all — which is why a Finder mount showed only the caller's own
     * files.
     */
    async #rootPropfind(actor: Actor, depth: string | string[]) {
        const responses = [propfindEntry('/', null, true)];
        if (depth === '0') return responses;

        const home = await this.stores.fsEntry.getEntryByPath(
            `/${actor.user!.username}`,
        );
        if (
            home &&
            (await rootShowsHome(
                actor,
                home,
                'read',
                this.services.acl,
                this.stores.permission,
            ))
        ) {
            responses.push(
                propfindEntry(maskEntryPath(home), home, home.isDir),
            );
        }

        const owners = new Set<string>();
        for (const share of await this.#sharedWithMe(actor)) {
            const owner = share.owner?.username;
            // Self-owned entries never appear in the share index, but the home
            // directory above already covers them if one ever did.
            if (owner && owner !== actor.user!.username) owners.add(owner);
        }
        for (const owner of owners) {
            responses.push(propfindEntry(`/${owner}`, { name: owner }, true));
        }

        return responses;
    }

    /**
     * PROPFIND responses for the virtual collection at `/<owner>`, listing one
     * child per item that owner shared with the actor, or null when `davPath`
     * isn't a bare username, is the actor's own, is readable for real, or the
     * actor holds nothing of theirs — the caller then continues down the normal
     * path and gets the 403 or 404 it would otherwise have given.
     *
     * Children are the `<uuid>` level rather than the shared item itself: the
     * item's own href sits one segment deeper, and a collection may only report
     * its direct members. Nothing here reaches past that level, so `Depth:
     * infinity` on a sharer's collection still enumerates only what they
     * shared, and everything below it goes through the ordinary resolve + ACL
     * path.
     */
    async #shareOwnerPropfind(
        actor: Actor,
        davPath: string,
        entry: FSEntry | null,
        depth: string | string[],
    ): Promise<string[] | null> {
        const segments = davPath.split('/').filter(Boolean);
        if (segments.length !== 1) return null;
        const owner = segments[0]!;
        if (owner === actor.user?.username) return null;
        // Every provisioned user's home directory is a real entry and a
        // sharer is necessarily provisioned, so no directory here means no
        // share to stand in for. Checked before the share lookup so an
        // unknown name costs a 404 rather than a listing.
        if (!entry?.isDir) return null;
        // An owner who shared their whole home directory has a real listing
        // here, and it beats the virtual one.
        if (await this.#canAccess(actor, entry.path, 'read')) return null;

        const shares = (await this.#sharedWithMe(actor)).filter(
            (share) => share.owner?.username === owner,
        );
        if (shares.length === 0) return null;

        const responses = [propfindEntry(davPath, { name: owner }, true)];
        if (depth !== '0') {
            for (const share of shares) {
                responses.push(
                    propfindEntry(
                        `/${owner}/${share.entryUid}`,
                        {
                            name: share.name,
                            uuid: share.entryUid,
                            modified: share.modified,
                        },
                        true,
                    ),
                );
            }
        }
        return responses;
    }

    /**
     * What has been shared with the actor, for the virtual collections above.
     * One page: WebDAV has no way to ask for the next one, so a caller holding
     * more shares than {@link SHARE_LISTING_CAP} sees the oldest that many.
     *
     * Listing also teaches the request's path masker every root it returns, so
     * an entry reached through one keeps that masked prefix on the way back out
     * instead of being masked against itself.
     */
    async #sharedWithMe(actor: Actor): Promise<ResolvedShare[]> {
        const page = await this.services.share.listSharedWithMe(actor, {
            limit: SHARE_LISTING_CAP,
        });
        return page.items;
    }

    #sendMultistatus(res: Response, responses: string[]): void {
        res.status(207)
            .set({ 'Content-Type': 'application/xml; charset=utf-8' })
            .send(wrapMultistatus(responses.join('\n')));
    }

    // -- PROPPATCH (stub — acknowledges but doesn't persist props) ---

    async #proppatch(
        res: Response,
        { actor, davPath, lockToken }: DavContext,
    ): Promise<void> {
        await this.#assertUnlocked(actor, [davPath], lockToken);
        const target = await this.stores.fsEntry.getEntryByPath(davPath);
        if (target) await this.#assertAccess(actor, target.path, 'write');
        else await this.#assertCreate(actor, davPath);
        res.status(207)
            .set({ 'Content-Type': 'application/xml; charset=utf-8' })
            .send(
                `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:"><D:response><D:href>${escapeXml(encodeURI(maskPathForRequest(davPath)))}</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`,
            );
    }

    // -- MKCOL -------------------------------------------------------

    async #mkcol(
        req: Request,
        res: Response,
        { actor, davPath, lockToken }: DavContext,
    ): Promise<void> {
        if (davPath === '/')
            throw new HttpError(403, 'Cannot create at root', {
                legacyCode: 'forbidden',
            });
        if (
            req.headers['content-length'] &&
            Number(req.headers['content-length']) > 0
        ) {
            throw new HttpError(415, 'MKCOL must not have a body', {
                legacyCode: 'bad_request',
            });
        }
        await this.#assertUnlocked(actor, [davPath], lockToken);
        const userId = actor.user!.id as number;
        await this.#assertCreate(actor, davPath);

        // A name only the collation matches is taken too.
        const existing = await this.stores.fsEntry.getEntryByPath(davPath, {
            foldedNames: true,
        });
        if (existing)
            throw new HttpError(405, 'Already exists', {
                legacyCode: 'bad_request',
            });

        const entry = await this.services.fs.mkdir(userId, {
            path: davPath,
        });
        this.#emitGuiEvent('outer.gui.item.added', entry);
        res.status(201)
            .set({
                'Content-Length': '0',
                Location: `${encodePathSegments(maskPathForRequest(davPath))}/`,
            })
            .end();
    }

    // Decided on the primary's row: a cached copy can carry an old ETag.
    async #assertPreconditions(
        req: Request,
        entry: FSEntry | null,
    ): Promise<void> {
        if (
            req.headers['if-match'] === undefined &&
            req.headers['if-none-match'] === undefined
        ) {
            return;
        }
        const current =
            entry &&
            (await this.stores.fsEntry.getEntryByUuidFromPrimary(entry.uuid));
        const targetEtag = current && entryEtag(current.uuid, current.modified);
        if (!preconditionsHold(req.headers, targetEtag)) {
            throw preconditionFailed();
        }
    }

    // -- PUT ---------------------------------------------------------

    async #put(
        req: Request,
        res: Response,
        { actor, davPath, lockToken }: DavContext,
    ): Promise<void> {
        const name = pathPosix.basename(davPath);
        if (MACOS_JUNK_REGEX.test(name)) {
            res.status(422).send('Ignored macOS metadata file');
            return;
        }
        await this.#assertUnlocked(actor, [davPath], lockToken);

        const userId = actor.user!.id as number;
        // Overwriting takes write on what is there, as `/fs/write` does;
        // creating takes write on the parent.
        const existing = await this.stores.fsEntry.getEntryByPath(davPath);
        const assertWritable = () =>
            existing
                ? this.#assertAccess(actor, existing.path, 'write')
                : this.#assertCreate(actor, davPath);
        await assertWritable();

        const contentLength = Number(
            req.headers['content-length'] ??
                req.headers['x-expected-entity-length'] ??
                0,
        );
        if (!contentLength && contentLength !== 0)
            throw new HttpError(400, 'Missing Content-Length', {
                legacyCode: 'bad_request',
            });
        await this.#assertPreconditions(req, existing);

        // Expect: 100-continue
        if (req.headers.expect === '100-continue') {
            (req.socket as { write?: (s: string) => void }).write?.(
                'HTTP/1.1 100 Continue\r\n\r\n',
            );
        }

        const createOnly = isCreateOnly(req);
        let writeResult: WriteResponse;
        try {
            writeResult = await this.services.fs.write(userId, {
                fileMetadata: {
                    path: davPath,
                    size: contentLength,
                    overwrite: !createOnly,
                    createMissingParents: true,
                },
                fileContent: req,
                // The body streams for as long as the client takes.
                beforeCommit: assertWritable,
            });
        } catch (err) {
            // A file created since the check refuses a create-only write.
            let createdSince: FSEntry | null = null;
            if (
                createOnly &&
                err instanceof HttpError &&
                err.statusCode === 409
            ) {
                try {
                    createdSince = await this.stores.fsEntry.getEntryByPath(
                        davPath,
                        { useTryHardRead: true, skipCache: true },
                    );
                } catch {
                    // The write's own 409 is the better answer.
                }
            }
            if (createdSince) throw preconditionFailed();
            throw err;
        }

        this.#emitGuiEvent(
            existing ? 'outer.gui.item.updated' : 'outer.gui.item.added',
            writeResult.fsEntry,
        );

        const fe = writeResult.fsEntry;
        const modified = fe.modified ?? fe.created ?? 0;
        res.status(existing ? 204 : 201)
            .set({
                ETag: entryEtag(fe.uuid, modified),
                'Last-Modified': entryDate(modified).toUTCString(),
            })
            .end();
    }

    // -- DELETE -------------------------------------------------------

    async #delete(
        req: Request,
        res: Response,
        { actor, davPath, lockToken }: DavContext,
    ): Promise<void> {
        await this.#assertUnlocked(actor, [davPath], lockToken);
        const userId = actor.user!.id as number;
        const entry = await this.stores.fsEntry.getEntryByPath(davPath);
        if (!entry) throw davNotFound();
        await this.#assertAccess(actor, entry.path, 'write');
        await this.#assertPreconditions(req, entry);

        await this.services.fs.remove(userId, { entry, recursive: true });
        this.#emitGuiEvent('outer.gui.item.removed', entry);
        res.status(204).end();
    }

    // -- COPY / MOVE -------------------------------------------------

    async #transfer(
        kind: 'copy' | 'move',
        req: Request,
        res: Response,
        { actor, davPath, lockToken }: DavContext,
    ): Promise<void> {
        const destPath = await this.#parseDestination(req);
        // A copy leaves the source in place, so only a move needs its lock.
        await this.#assertUnlocked(
            actor,
            kind === 'move' ? [davPath, destPath] : [destPath],
            lockToken,
        );

        const userId = actor.user!.id as number;
        const source = await this.stores.fsEntry.getEntryByPath(davPath);
        if (!source) throw davNotFound();
        await this.#assertAccess(
            actor,
            source.path,
            kind === 'move' ? 'write' : 'read',
        );
        await this.#assertCreate(actor, destPath);

        const overwrite = req.headers.overwrite !== 'F';
        const [destExists, destParent] = await Promise.all([
            this.stores.fsEntry.getEntryByPath(destPath, { foldedNames: true }),
            this.stores.fsEntry.getEntryByPath(pathPosix.dirname(destPath)),
        ]);
        if (destExists && !overwrite)
            throw new HttpError(412, 'Destination exists and Overwrite=F', {
                legacyCode: 'conflict',
            });
        if (!destParent?.isDir)
            throw new HttpError(
                409,
                'Destination parent missing or not a directory',
                { legacyCode: 'dest_is_not_a_directory' },
            );
        await this.#assertPreconditions(req, source);

        const transfer = {
            source,
            destinationParent: destParent,
            newName: pathPosix.basename(destPath),
            overwrite,
        };
        // Announcing what the transfer replaced keeps a ghost row off other
        // clients.
        if (kind === 'copy') {
            const copy = await this.services.fs.copy(userId, transfer);
            this.#emitGuiEvent(
                'outer.gui.item.added',
                copy,
                undefined,
                destExists,
            );
        } else {
            const moved = await this.services.fs.move(userId, transfer);
            this.#emitGuiEvent(
                'outer.gui.item.moved',
                moved,
                { old_path: davPath },
                destExists,
            );
        }
        res.status(destExists ? 204 : 201).end();
    }

    // -- LOCK --------------------------------------------------------

    async #lock(
        req: Request,
        res: Response,
        { actor, davPath, lockToken: headerToken }: DavContext,
    ): Promise<void> {
        const r = this.clients.redis;

        // ACL must succeed before any lock state is touched — otherwise
        // an authenticated user could lock paths they don't own (e.g. `/`)
        // and block writes for everyone else. A path with nothing at it yet
        // is a lock-null resource, locked ahead of its create.
        const target = await this.stores.fsEntry.getEntryByPath(davPath);
        if (target) await this.#assertAccess(actor, target.path, 'write');
        else await this.#assertCreate(actor, davPath);

        const timeoutSeconds = parseLockTimeout(
            req.headers.timeout as string | undefined,
        );

        // Refresh existing lock
        if (headerToken) {
            const existing = await getLockIfValid(r, headerToken);
            if (!existing)
                throw new HttpError(412, 'Lock token not found', {
                    legacyCode: 'conflict',
                });
            // The access check above was for `davPath`, so only that path's
            // lock is refreshed.
            if (existing.path !== davPath)
                throw new HttpError(403, 'Lock token does not match this path', {
                    legacyCode: 'forbidden',
                });
            await refreshLock(r, headerToken, timeoutSeconds);
            res.status(200)
                .set({
                    'Content-Type': 'application/xml; charset=utf-8',
                    ...DAV_HEADERS,
                })
                .send(
                    lockResponseXml(
                        headerToken,
                        davPath,
                        existing.lockScope,
                        timeoutSeconds,
                    ),
                );
            return;
        }

        // Parse requested scope from XML body
        let lockScope: 'exclusive' | 'shared' = 'exclusive';
        const body = req.body as Record<string, unknown> | undefined;
        if (body?.lockinfo) {
            const info = body.lockinfo as Record<string, unknown>;
            const scope = info.lockscope as Record<string, unknown> | undefined;
            if (scope?.shared !== undefined) lockScope = 'shared';
        }

        // Check for conflicts
        const conflicting = (await getFileLocks(r, davPath)).filter(
            (lock) =>
                lockScope === 'exclusive' || lock.lockScope === 'exclusive',
        );
        if (await this.#anyLockStands(actor, conflicting)) {
            throw new HttpError(423, 'Locked — conflicting lock exists', {
                legacyCode: 'conflict',
            });
        }

        const token = await createLock(
            r,
            davPath,
            lockScope,
            timeoutSeconds,
            actor.user.id,
        );
        const status = 200;

        res.status(status)
            .set({
                'Content-Type': 'application/xml; charset=utf-8',
                'Lock-Token': `<${token}>`,
                ...DAV_HEADERS,
            })
            .send(lockResponseXml(token, davPath, lockScope, timeoutSeconds));
    }

    // -- UNLOCK ------------------------------------------------------

    async #unlock(
        req: Request,
        res: Response,
        { actor, davPath }: DavContext,
    ): Promise<void> {
        const r = this.clients.redis;
        const tokenHeader = req.headers['lock-token'] as string | undefined;
        const token = extractLockToken(tokenHeader);
        if (!token)
            throw new HttpError(400, 'Missing Lock-Token header', {
                legacyCode: 'token_missing',
            });

        const lock = await getLockIfValid(r, token);
        if (!lock) {
            // Idempotent — if already expired, just 204.
            res.status(204).end();
            return;
        }
        if (lock.path !== davPath)
            throw new HttpError(403, 'Lock token does not match this path', {
                legacyCode: 'forbidden',
            });

        if (
            lock.holderUserId !== undefined &&
            lock.holderUserId !== actor.user.id &&
            !(await this.#canWriteAt(actor, davPath, { asOwner: true }))
        ) {
            throw new HttpError(403, 'Permission denied', {
                legacyCode: 'permission_denied',
            });
        }

        await deleteLock(r, token);
        res.status(204).end();
    }

    /** 423 when a lock covering any of `paths` stands in the caller's way. */
    async #assertUnlocked(
        actor: Actor,
        paths: string[],
        lockToken: string | null,
    ): Promise<void> {
        const blocking = await Promise.all(
            paths.map((path) =>
                getBlockingLocks(this.clients.redis, path, lockToken),
            ),
        );
        if (await this.#anyLockStands(actor, blocking.flat())) {
            throw new HttpError(423, 'Locked', { legacyCode: 'conflict' });
        }
    }

    /**
     * Whether any of `locks` still holds: one doesn't while its holder can't
     * write there. It's left to expire rather than deleted, since these reads
     * can come from a replica that is behind.
     */
    async #anyLockStands(actor: Actor, locks: LockInfo[]): Promise<boolean> {
        for (const lock of locks) {
            const holderId = lock.holderUserId;
            if (holderId === undefined || holderId === actor.user.id)
                return true;
            const holder = await this.stores.user.getById(holderId);
            if (
                holder &&
                !holder.suspended &&
                (await this.#canWriteAt(makeActor({ user: holder }), lock.path))
            ) {
                return true;
            }
        }
        return false;
    }

    /**
     * `<D:activelock>` elements for the locks taken on this entry. The token
     * goes only to its holder and the entry's owner, and only while they can
     * write here.
     */
    async #lockDiscovery(
        actor: Actor,
        entry: FSEntry,
        davPath: string,
    ): Promise<string> {
        const locks = await getLocksAt(this.clients.redis, davPath);
        if (locks.length === 0) return '';
        const owns = isInHomeOf(actor, entry.path);
        const canWrite = await this.#canAccess(actor, entry.path, 'write');
        return locks
            .map((lock) =>
                activeLockXml({
                    ...lock,
                    lockToken:
                        canWrite &&
                        (owns || lock.holderUserId === actor.user.id)
                            ? lock.lockToken
                            : null,
                    root: maskEntryPath(entry),
                    timeoutSeconds: remainingSeconds(lock),
                }),
            )
            .join('');
    }

    /**
     * PROPFIND responses for the virtual collection at `/<owner>/<uuid>`, or
     * null when `davPath` isn't that shape, the uuid doesn't resolve to an
     * entry of `owner`'s, or the actor cannot read the share — the caller falls
     * through to 404 in every null case, so an unauthorized probe learns
     * nothing about whether the uuid exists.
     */
    async #shareRootParentPropfind(
        actor: Actor,
        davPath: string,
        depth: string | string[],
    ): Promise<string[] | null> {
        const parsed = parseMaskedSharePath(davPath);
        if (!parsed || parsed.tail !== '') return null;
        if (parsed.ownerUsername === actor.user?.username) return null;

        const root = await this.stores.fsEntry.getEntryByUuid(parsed.rootUuid);
        if (!root) return null;
        // Same guard as resolveSharePath: the mask names the owner, so the
        // uuid must be theirs.
        if (root.path.split('/')[1] !== parsed.ownerUsername) return null;

        const allowed = await this.services.acl.check(
            actor,
            this.services.acl.fsDescriptor(root.path),
            'read',
        );
        if (!allowed) return null;

        const maskedRoot = `/${parsed.ownerUsername}/${root.uuid}/${root.name}`;
        // The uuid segment has no name of its own, so it borrows the shared
        // item's — a client that reads `displayname` shows something
        // recognizable rather than a bare uuid.
        const responses = [propfindEntry(davPath, { name: root.name }, true)];
        if (depth !== '0') {
            responses.push(propfindEntry(maskedRoot, root, root.isDir));
        }
        return responses;
    }

    // -- ACL helpers -------------------------------------------------

    // Checks take the path an entry is stored under, never the request's
    // spelling of it: the path lookup can match a differently-cased row (MySQL
    // collates `fsentries.path` case-insensitively), while the ACL's path rules
    // — home, Public — compare exactly. Only a create, whose target has no row
    // yet, falls back to a requested path.

    async #canAccess(
        actor: Actor,
        path: string,
        mode: 'read' | 'write',
    ): Promise<boolean> {
        const acl = this.services.acl;
        return await acl.check(actor, acl.fsDescriptor(path), mode);
    }

    /**
     * Refused the way `/fs` refuses: a caller who can't even see the target
     * gets the same 404 as for a path with nothing at it, so a refusal never
     * confirms that something exists.
     */
    async #assertAccess(
        actor: Actor,
        path: string,
        mode: 'read' | 'write',
    ): Promise<void> {
        const acl = this.services.acl;
        const descriptor = acl.fsDescriptor(path);
        if (await acl.check(actor, descriptor, mode)) return;
        const safe = await acl.getSafeAclError(actor, descriptor, mode);
        if (safe.status === 404) throw davNotFound();
        throw new HttpError(403, 'Permission denied', {
            legacyCode: 'permission_denied',
        });
    }

    /** Write on what is stored at `path`, or on its parent when nothing is. */
    async #canWriteAt(
        actor: Actor,
        path: string,
        { asOwner = false } = {},
    ): Promise<boolean> {
        const { fsEntry } = this.stores;
        const entry =
            (await fsEntry.getEntryByPath(path)) ??
            (await fsEntry.getEntryByPath(pathPosix.dirname(path)));
        if (!entry || (asOwner && !isInHomeOf(actor, entry.path))) return false;
        return this.#canAccess(actor, entry.path, 'write');
    }

    /** Write on the parent of a path about to be created at `targetPath`. */
    async #assertCreate(actor: Actor, targetPath: string): Promise<void> {
        const parentPath = pathPosix.dirname(targetPath);
        const parent = await this.stores.fsEntry.getEntryByPath(parentPath);
        await this.#assertAccess(actor, parent?.path ?? parentPath, 'write');
    }

    // -- Event emission ----------------------------------------------

    #emitGuiEvent(
        eventName: GuiItemEventName,
        entry: FSEntry,
        extra?: Record<string, unknown>,
        replaced?: FSEntry | null,
    ): void {
        void (async () => {
            try {
                await emitGuiItemEvent(
                    this.clients.event,
                    eventName,
                    entry,
                    extra,
                    replaced,
                );
            } catch {
                // non-critical
            }
        })();
    }

    // -- Misc helpers ------------------------------------------------

    async #parseDestination(req: Request): Promise<string> {
        const dest = req.headers.destination as string | undefined;
        if (!dest)
            throw new HttpError(400, 'Missing Destination header', {
                legacyCode: 'bad_request',
            });
        let pathname: string;
        try {
            pathname = new URL(dest, `http://${req.headers.host}`).pathname;
        } catch {
            pathname = dest;
        }
        let raw: string;
        try {
            raw = decodeURIComponent(pathname);
        } catch {
            throw new HttpError(400, 'Malformed Destination header', {
                legacyCode: 'bad_request',
            });
        }
        // The destination is addressed the same way as the request path, so a
        // client that browsed into a share names its target the same way too.
        return withoutTrailingSlash(
            await resolveSharePath(
                this.stores.fsEntry,
                Context.get('actor'),
                raw,
            ),
        );
    }
}

/**
 * Clients address collections as `/dir/` or `/dir` interchangeably; locks are
 * keyed by path, so both must name the same one.
 */
function withoutTrailingSlash(path: string): string {
    return path.replace(/(?<=.)\/+$/u, '');
}

/** Whether `path` is in the actor's own tree, whoever else can write there. */
function isInHomeOf(actor: Actor, path: string): boolean {
    return path.split('/')[1] === actor.user.username;
}

// -- Middleware helpers -----------------------------------------------

/**
 * Answer a CORS preflight before anything can reject it. True when this request
 * was one and has been answered.
 *
 * A browser sends a credential-less `OPTIONS` ahead of any cross-origin
 * PROPFIND/GET/PUT and treats a non-2xx reply as a failed preflight, never
 * sending the real request. The authenticated OPTIONS path answers 401, which
 * blocked every browser DAV client — the VS Code app's mount included — before
 * it could present a token.
 *
 * Only an actual preflight is answered here: it's the one OPTIONS that carries
 * `Access-Control-Request-Method`. A native client's plain OPTIONS still goes
 * through auth, so macOS keeps getting the 401-with-`DAV:` reply it opens a
 * mount with.
 */
function answerPreflight(req: Request, res: Response): boolean {
    if (!req.headers.origin || !req.headers['access-control-request-method']) {
        return false;
    }
    // `Allow-Origin`/`-Methods`/`-Headers` were set on the way in by the
    // server's CORS middleware. `Max-Age` is what belongs here specifically:
    // without it a browser re-preflights every URL every few seconds, doubling
    // the request count of a mount and its share of the DAV rate limit.
    res.status(200)
        .set({
            ...DAV_HEADERS,
            Allow: ALLOW_METHODS,
            'Access-Control-Max-Age': PREFLIGHT_MAX_AGE,
            'Content-Length': '0',
        })
        .end();
    return true;
}

/** DAV clients read a status and a plain-text reason, not our JSON error shape. */
function sendDavError(res: Response, err: unknown): void {
    if (res.headersSent) return;
    if (err instanceof HttpError) {
        res.status(err.statusCode).send(err.message);
        return;
    }
    if (isCharsetMismatch(err)) {
        res.status(400).send('Bad Request');
        return;
    }
    console.error('[webdav] unhandled error', err);
    res.status(500).send('Internal Server Error');
}

function passwordLockedError(): HttpError {
    return new HttpError(
        429,
        'Too many incorrect passwords for this account. Reset your password, or try again later.',
        { legacyCode: 'too_many_requests', code: 'login_locked' },
    );
}

function preconditionFailed(): HttpError {
    return new HttpError(412, 'Precondition Failed', {
        legacyCode: 'conflict',
    });
}

/** `If-None-Match: *` alone: create only, never overwrite. */
function isCreateOnly(req: Request): boolean {
    return (
        req.headers['if-match'] === undefined &&
        req.headers['if-none-match']?.trim() === '*'
    );
}

/** Nothing there — or nothing the caller may know is there; they read alike. */
function davNotFound(): HttpError {
    return new HttpError(404, 'Not Found', { legacyCode: 'not_found' });
}

// -- XML helpers ------------------------------------------------------

/** A path as a URL path: every segment percent-encoded, slashes kept. */
function encodePathSegments(path: string): string {
    return path.split('/').map(encodeURIComponent).join('/');
}

function escapeXml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

const MULTISTATUS_OPEN =
    '<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">\n';
const MULTISTATUS_CLOSE = '\n</D:multistatus>';

function wrapMultistatus(inner: string): string {
    return `${MULTISTATUS_OPEN}${inner}${MULTISTATUS_CLOSE}`;
}

/**
 * FSEntry timestamps are Unix seconds. Entries with nothing stored fall back to
 * an ISO string literal, so both forms have to be accepted here.
 */
function toEpochSeconds(ts: number | string): number {
    return typeof ts === 'number'
        ? Math.floor(ts)
        : Math.floor(new Date(ts).getTime() / 1000);
}

/** `Date` takes milliseconds, so entry seconds must be scaled to format them. */
function entryDate(ts: number | string): Date {
    return new Date(toEpochSeconds(ts) * 1000);
}

/**
 * Opaque validator. Built from seconds so every verb emits the same ETag for an
 * entry — a client that gets one value from PROPFIND and another from GET
 * treats the resource as changed and re-fetches it on every pass.
 */
function entryEtag(uid: string, ts: number | string): string {
    return `"${uid}-${toEpochSeconds(ts)}"`;
}

/**
 * What a `<D:response>` needs to describe one resource. An {@link FSEntry}
 * satisfies it; the virtual collections a share mask invents pass whatever they
 * know, which is sometimes only a name.
 */
type PropfindTarget = Partial<
    Pick<FSEntry, 'name' | 'uuid' | 'modified' | 'created' | 'size'>
>;

function propfindEntry(
    href: string,
    entry: PropfindTarget | null,
    isDir: boolean,
    activeLocks = '',
): string {
    const encodedHref =
        encodeURI(href) + (isDir && !href.endsWith('/') ? '/' : '');
    const modified =
        entry?.modified ?? entry?.created ?? '2025-01-01T00:00:00Z';
    const created = entry?.created ?? '2025-01-01T00:00:00Z';
    const name = entry?.name ?? (pathPosix.basename(href) || '/');
    const uid = entry?.uuid ?? 'root';

    let props = `
        <D:displayname>${escapeXml(String(name))}</D:displayname>
        <D:getlastmodified>${entryDate(modified).toUTCString()}</D:getlastmodified>
        <D:creationdate>${entryDate(created).toISOString()}</D:creationdate>
        <D:resourcetype>${isDir ? '<D:collection/>' : ''}</D:resourcetype>
        <D:getetag>${entryEtag(uid, modified)}</D:getetag>
        <D:supportedlock>
          <D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>
          <D:lockentry><D:lockscope><D:shared/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>
        </D:supportedlock>
        <D:lockdiscovery>${activeLocks}</D:lockdiscovery>
        <D:ishidden>0</D:ishidden>`;

    if (!isDir && entry) {
        props += `\n        <D:getcontentlength>${entry.size ?? 0}</D:getcontentlength>`;
        const mime = lookupMime(name) || 'application/octet-stream';
        props += `\n        <D:getcontenttype>${escapeXml(mime)}</D:getcontenttype>`;
    }

    return `  <D:response>
    <D:href>${escapeXml(encodedHref)}</D:href>
    <D:propstat>
      <D:prop>${props}
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
}

const remainingSeconds = ({ expiresAt }: ActiveLock): number =>
    Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000));

function activeLockXml(lock: {
    /** Null leaves the token out. */
    lockToken: string | null;
    /** The locked path as the client addresses it. */
    root: string;
    lockScope: 'exclusive' | 'shared';
    timeoutSeconds: number;
}): string {
    const token = lock.lockToken
        ? `
      <D:locktoken><D:href>${escapeXml(lock.lockToken)}</D:href></D:locktoken>`
        : '';
    return `
    <D:activelock>
      <D:locktype><D:write/></D:locktype>
      <D:lockscope><D:${lock.lockScope}/></D:lockscope>
      <D:depth>0</D:depth>
      <D:owner><D:href>webdav-user</D:href></D:owner>
      <D:timeout>Second-${lock.timeoutSeconds}</D:timeout>${token}
      <D:lockroot><D:href>${escapeXml(encodePathSegments(lock.root))}</D:href></D:lockroot>
    </D:activelock>`;
}

function lockResponseXml(
    lockToken: string,
    path: string,
    lockScope: 'exclusive' | 'shared',
    timeoutSeconds: number,
): string {
    return `<?xml version="1.0" encoding="utf-8"?>
<D:prop xmlns:D="DAV:">
  <D:lockdiscovery>${activeLockXml({ lockToken, root: maskPathForRequest(path), lockScope, timeoutSeconds })}
  </D:lockdiscovery>
</D:prop>`;
}
