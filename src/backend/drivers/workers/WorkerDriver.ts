/*
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify it under the
 * terms of the GNU Affero General Public License as published by the Free
 * Software Foundation, either version 3 of the License, or (at your option) any
 * later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
 * FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more
 * details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see
 * [https://www.gnu.org/licenses/](https://www.gnu.org/licenses/).
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type { EventMetadata } from '../../clients/event/types.js';
import {
    assertActorEmailVerified,
    makeActor,
    requireContextUserActor,
    type Actor,
} from '../../core/actor.js';
import { HttpError, type LegacyErrorCodes } from '../../core/http/HttpError.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import {
    WORKER_SUBDOMAIN_PREFIX,
    type SubdomainRow,
} from '../../stores/subdomain/SubdomainStore.js';
import {
    DEFAULT_FREE_SUBSCRIPTION,
    DEFAULT_TEMP_SUBSCRIPTION,
} from '../../services/metering/consts.js';
import type { DriverConcurrentConfig, DriverRateLimitConfig } from '../meta.js';
import { appDataRootPath } from '../../services/permission/appDataScopes.js';
import { PuterDriver } from '../types.js';
import { BoundedTtlMap } from '../../util/boundedTtlMap.js';
import {
    awaitLater,
    runWithConcurrencyLimit,
    withTimeout,
} from '../../util/concurrency.js';
import { isUniqueViolation } from '../../util/dbError.js';
import { assertRentedUnitRoom } from '../../util/rentedUnits.js';
import { loadFileInput } from '../util/fileInput.js';
import {
    normalizeLimit,
    normalizeOffset,
    openIdCursor,
    sealCursor,
} from '../../util/pagination.js';

const CF_BASE_URL = 'https://api.cloudflare.com/client/v4/accounts';

/** Runtime settings every deployed worker gets, locally and upstream. */
export const WORKER_COMPATIBILITY_DATE = '2025-07-15';
export const WORKER_COMPATIBILITY_FLAGS = ['global_fetch_strictly_public'];
const WORKER_NAME_REGEX = /^[a-zA-Z0-9_-]+$/;
/** `subdomains.subdomain` is varchar(64) and holds `workers.puter.<name>`. */
export const WORKER_NAME_MAX_LENGTH = 64 - WORKER_SUBDOMAIN_PREFIX.length;
/** Puter.js names a worker's default sandbox app `sandbox-<workerName>`. */
const SANDBOX_APP_PREFIX = 'sandbox-';
/** The page a sandbox app points at, served on the `worker-sandbox` subdomain. */
const isWorkerSandboxUrl = (url: unknown): boolean => {
    try {
        return new URL(String(url)).hostname.split('.')[0] === 'worker-sandbox';
    } catch {
        return false;
    }
};
/** Cap on ordinary workers while user-scope handlers are off. */
const MAX_WORKERS_PER_USER = 100;
/**
 * Worker rows read per page, and edge calls in flight, when an owner's
 * suspension changes.
 */
const SUSPENSION_PAGE = 500;
const SUSPENSION_CONCURRENCY = 5;

/**
 * Opt-in key for `create()` that skips the admission checks a _new_ worker has
 * to clear — the per-user limit and the verified-email gate — for a worker that
 * already exists and cleared them when it was first created. Re-running
 * admission on an existing worker can only take a working worker away from its
 * owner.
 *
 * Deliberately a symbol, not a named field: driver arguments arrive as parsed
 * JSON from the caller and are passed through untouched, and `JSON.parse` can
 * never produce a symbol-keyed property. Only in-process code holding this
 * import can set it. A string key here would be a privilege-escalation hole.
 */
export const INTERNAL_ADMISSION_BYPASS = Symbol(
    'workers.internalAdmissionBypass',
);

/**
 * Opt-in key for `create()` that deploys under a caller-chosen script name and
 * grouping instead of the default one-script-per-`workerName` layout, and skips
 * the `subdomains` bookkeeping entirely.
 *
 * It exists for callers that derive a script's identity from something they
 * already own — where its source file lives, say — and so have nothing to look
 * up when a request arrives and no row to keep in sync with the filesystem.
 * Everything else about the deploy is deliberately unchanged: same source read,
 * same preamble, same token minting, so a second deploy path cannot drift from
 * this one.
 *
 * A symbol for the same reason as `INTERNAL_ADMISSION_BYPASS`: `JSON.parse` can
 * never produce one, so a request body cannot reach it. Choosing a script name
 * is choosing what a deploy overwrites, and that has to stay in-process.
 */
export const INTERNAL_DEPLOY_TARGET = Symbol('workers.internalDeployTarget');

/** Operator teardown key; a symbol keeps it off the `/drivers/call` surface. */
export const INTERNAL_ADMIN_DESTROY = Symbol('workers.internalAdminDestroy');

/**
 * Key for `create()` that only redeploys the row with this uuid, while it still
 * has this app binding, under that binding: it never inserts a row, and answers
 * 404 once the row or its binding is gone. `Symbol.for` so a caller can name it
 * without importing it; parsed JSON still can't produce it.
 */
export const INTERNAL_REDEPLOY_ONLY = Symbol.for('puter.workers.redeployOnly');

export interface RedeployOnly {
    uuid: string;
    appOwner: number | null;
}

const appOwnerOf = (row: SubdomainRow): number | null =>
    row.app_owner === null || row.app_owner === undefined
        ? null
        : Number(row.app_owner);

const workerNotFound = () =>
    new HttpError(404, 'Worker not found', { legacyCode: 'not_found' });

/**
 * Set on a failed `create()` result when the deploy backend rejected the script
 * itself, so deploying the same source again fails the same way. A symbol so it
 * stays out of the JSON response.
 */
export const DEPLOY_SCRIPT_REJECTED = Symbol('workers.deployScriptRejected');

/** What the operator teardown reports back, for the caller's audit trail. */
export interface AdminDestroyResult {
    subdomain: string;
    userId: number;
    workerName: string;
}

/** The edge refused a script delete: neither success nor "no such script". */
export class WorkerTakedownRefusedError extends Error {
    constructor(
        readonly status: number,
        readonly detail: string | undefined,
    ) {
        super(
            `Cloudflare refused the script delete (status ${status})${
                detail ? `: ${detail}` : ''
            }`,
        );
        this.name = 'WorkerTakedownRefusedError';
    }
}

const CF_DELETE_TIMEOUT_MS = 15_000;
// Cloudflare Workers API code 10007: Worker or workers.dev subdomain not found.
const CF_SCRIPT_NOT_FOUND_CODE = 10007;
// Upload errors caused by the script: unparseable, too large, no handlers or
// unsupported ones. 10021 is any validation error, so only its startup
// exceptions count. The edge also reports its own failures as an uncaught
// "internal error; reference = …", which a retry can get past.
const CF_SCRIPT_ERROR_CODES = new Set([10006, 10027, 10068, 10069]);
const CF_VALIDATION_ERROR_CODE = 10021;

const isCfScriptError = (e: { code?: unknown; message?: unknown }): boolean => {
    const message = typeof e.message === 'string' ? e.message : '';
    if (/^Uncaught Error: internal error; reference = /.test(message))
        return false;
    return (
        CF_SCRIPT_ERROR_CODES.has(Number(e.code)) ||
        (Number(e.code) === CF_VALIDATION_ERROR_CODE &&
            /^(Uncaught |Script startup)/.test(message))
    );
};

/** Only a plain refusal where every error is the script's own. */
const isScriptRejection = (
    status: number,
    errors: Array<{ code?: unknown; message?: unknown }>,
): boolean =>
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429 &&
    errors.length > 0 &&
    errors.every(isCfScriptError);

// What `fetch` rejects with when the edge never answered: timeout, transport.
const isEdgeTransportError = (err: unknown): boolean =>
    err instanceof TypeError ||
    (err instanceof Error &&
        (err.name === 'TimeoutError' || err.name === 'AbortError'));

export interface InternalDeployTarget {
    /** Script name to deploy under, in place of `workerName`. */
    scriptName: string;
    /** Site row that owns the deployed worker credential. */
    siteUid?: string;
    /** That site's subdomain name; required alongside `siteUid`. */
    siteSubdomain?: string;
    /** Grouping to deploy into, in place of the configured default. */
    namespace?: string;
    /**
     * Which runtime to prepend. The default `router` one gives user code
     * `router` and a `me` built from the worker's own token; `events` gives it
     * neither and answers one platform route.
     */
    runtime?: WorkerRuntime;
    /**
     * Source to deploy, in place of reading `filePath` out of the caller's FS.
     * For callers whose source is generated rather than stored, so there is no
     * file to keep in step with what is deployed.
     */
    source?: string;
    /**
     * Deploy without a worker token. The script gets no `puter_auth` binding
     * and so nothing to act as on its own behalf.
     */
    omitOwnerToken?: true;
    /** Extra secret bindings for the deployed script. */
    secrets?: Record<string, string>;
    /**
     * Labels stored alongside the script. A name derived from a hash cannot be
     * read backwards, so labels are the only way to enumerate afterwards which
     * scripts belong to what.
     */
    tags?: string[];
    /**
     * Per-invocation CPU limit in milliseconds, sent with the upload. Unset
     * sends no limit. Ignored by the local runtime.
     */
    cpuMs?: number;
}

const MAX_SOURCE_SIZE = 10 * 1024 * 1024; // 10 MB
// How far to scan an app's child apps when resolving which workers it may
// see. A user is capped at their plan's rented units, so only that many
// child apps can actually own a worker; the ceiling is generous slack over that.
const CHILD_APP_SCAN_LIMIT = 1000;

// -- Preamble --------------------------------------------------------
//
// A preamble is a built JS bundle providing puter.js and the runtime user code
// runs inside. It's baked into the source sent to Cloudflare Workers. One per
// runtime, built by `src/worker`; without the file, that runtime cannot deploy.

export type WorkerRuntime = 'router' | 'events';

interface LoadedPreamble {
    source: string;
    /** Lines of preamble, so a stack trace can be reported against user code. */
    lineCount: number;
}

const PREAMBLE_FILES: Record<WorkerRuntime, string> = {
    router: 'workerPreamble.js',
    events: 'eventsWorkerPreamble.js',
};

let preambleError = false;
let preambleVersion: string | null = null;

const loadPreamble = (
    file: string,
    captureVersion: boolean,
): LoadedPreamble | null => {
    try {
        // Five levels up from `dist/src/backend/drivers/workers` (compiled
        // runtime); four when running from `src/backend/drivers/workers`
        // directly (vitest transforms the TS sources in place).
        const preamblePath = [
            path.join(__dirname, `../../../../../src/worker/dist/${file}`),
            path.join(__dirname, `../../../../src/worker/dist/${file}`),
        ].find((candidate) => existsSync(candidate));
        if (!preamblePath) throw new Error(`${file} not found`);
        console.log('reading: ' + preamblePath);
        const source = readFileSync(preamblePath, 'utf-8');

        // Only the router preamble's version is tracked — it is the one every
        // ordinary worker carries, and reported via `currentPreambleVersion()`.
        if (captureVersion) {
            const versionMatch =
                /^var __PUTER_PREAMBLE_VERSION__\s*=\s*"([^"]+)"/.exec(source);
            if (versionMatch) preambleVersion = versionMatch[1];
        }

        return { source, lineCount: source.split('\n').length - 1 };
    } catch {
        console.warn(
            `[workers] preamble ${file} not built — workers using that runtime will not deploy.`,
        );
        return null;
    }
};

const preambles: Partial<Record<WorkerRuntime, LoadedPreamble>> = {};
for (const [runtime, file] of Object.entries(PREAMBLE_FILES)) {
    const loaded = loadPreamble(file, runtime === 'router');
    if (loaded) preambles[runtime as WorkerRuntime] = loaded;
    // Only the ordinary runtime is a boot requirement: an install with a stale
    // build should refuse to start rather than serve workers without puter.js,
    // but it should not refuse to start over a runtime nothing has deployed.
    else if (runtime === 'router') preambleError = true;
}

/**
 * The puter.js/router preamble prepended to every worker's source before
 * deploy. Exposed so the local-workerd path (`LocalWorkerService`) can build
 * the same `preamble + sourceCode` script when it lazily re-deploys a worker
 * into Miniflare after a server restart.
 */
export function getWorkerPreamble(runtime: WorkerRuntime = 'router'): string {
    return preambles[runtime]?.source ?? '';
}

/**
 * Driver exposing the `workers` interface — Cloudflare Workers deployment,
 * lifecycle, and file-path queries.
 *
 * Each "worker" is a JS file in the user's Puter FS, deployed to Cloudflare
 * Workers. A corresponding `subdomains` row with subdomain
 * `workers.puter.<name>` ties the worker to its source file.
 *
 * Config: `config.workers.{XAUTHKEY, ACCOUNTID, namespace?,
 * internetExposedUrl?, loggingUrl?}`.
 */
export class WorkerDriver extends PuterDriver {
    readonly driverInterface = 'workers';
    // puter-js calls this as `workers:worker-service` (see Workers.js). Keep the name aligned.
    readonly driverName = 'worker-service';
    readonly isDefault = true;

    // Without this the driver falls back to the generic 600/minute default,
    // which is far too loose for `create` — every call reads the source out
    // of the user's FS, bundles it, and provisions upstream.
    //
    // Deploys still get their own tighter budget, but not a single-digit one:
    // developing against workers means redeploying on every change, and a
    // tooling client that deploys a set of them does it back to back. The
    // in-flight cap below is what bounds the concurrent bundling work; this
    // window is only here to stop a loop.
    readonly rateLimit: DriverRateLimitConfig = {
        // Everything that isn't `create`/`destroy` is a metadata read —
        // listing workers, resolving one by name, enumerating its files — and
        // a client walks several of those per deploy and again per page of a
        // listing. Cheap to serve, so the budget only catches a loop.
        default: {
            limit: 600,
            window: 60_000,
            bySubscription: {
                [DEFAULT_FREE_SUBSCRIPTION]: 300,
                [DEFAULT_TEMP_SUBSCRIPTION]: 150,
            },
        },
        methods: {
            create: {
                limit: 120,
                window: 60_000,
                bySubscription: {
                    [DEFAULT_FREE_SUBSCRIPTION]: 80,
                    [DEFAULT_TEMP_SUBSCRIPTION]: 40,
                },
            },
            destroy: {
                limit: 30,
                window: 60_000,
                bySubscription: {
                    [DEFAULT_FREE_SUBSCRIPTION]: 20,
                    [DEFAULT_TEMP_SUBSCRIPTION]: 10,
                },
            },
        },
    };

    readonly concurrent: DriverConcurrentConfig = {
        default: {
            limit: 10,
            bySubscription: {
                [DEFAULT_FREE_SUBSCRIPTION]: 5,
                [DEFAULT_TEMP_SUBSCRIPTION]: 3,
            },
        },
        methods: {
            // Deploys are the expensive path; the floor stays at 2 so a
            // client that kicks off a second deploy while the first is
            // still settling doesn't get a spurious rejection.
            create: {
                limit: 5,
                bySubscription: {
                    [DEFAULT_FREE_SUBSCRIPTION]: 2,
                    [DEFAULT_TEMP_SUBSCRIPTION]: 2,
                },
            },
        },
    };

    #cfBaseUrl = '';
    #useLocalWorkerd = false;
    #hotReloadSubscribed = false;
    #sourceReloads = new Map<
        string,
        { latest: FSEntry | null; promise: Promise<void> }
    >();
    // Row uids this process tore down itself; its own announcement skips them.
    #tornDown = new BoundedTtlMap<string, true>({
        maxEntries: 1000,
        ttlMs: 30_000,
    });

    static currentPreambleVersion(): string | null {
        return preambleVersion;
    }

    override onServerStart(): void {
        const cfg = this.#workerConfig();
        if (cfg.ACCOUNTID) {
            this.#cfBaseUrl = `${CF_BASE_URL}/${cfg.ACCOUNTID}/workers`;
            if (cfg.namespace) {
                this.#cfBaseUrl += `/dispatch/namespaces/${cfg.namespace}`;
            }
            // Missing the events preamble is the same boot failure as the
            // router one, but only when events workers are actually
            // configured to deploy — an install that has never turned that on
            // must not refuse to start over a runtime nothing uses.
            const missingEvents =
                this.config.events?.workerRuntime === true && !preambles.events;
            if (preambleError || missingEvents) {
                const missing = [
                    preambleError ? 'router' : null,
                    missingEvents ? 'events' : null,
                ].filter((name): name is string => name !== null);
                throw new Error(
                    `[workers] preamble(s) not built for: ${missing.join(', ')} — workers configured to be enabled. Halting start`,
                );
            }
        } else if (cfg.localServer) {
            this.#useLocalWorkerd = true;
        }
        this.#subscribeHotReload();
    }

    // -- Driver methods ----------------------------------------------

    async create(args: {
        appId: string;
        workerName: string;
        filePath: string;
        authorization?: string;
        [INTERNAL_ADMISSION_BYPASS]?: boolean;
        [INTERNAL_DEPLOY_TARGET]?: InternalDeployTarget;
        [INTERNAL_REDEPLOY_ONLY]?: RedeployOnly;
    }): Promise<unknown> {
        const actor = requireContextUserActor();
        const skipAdmission = args[INTERNAL_ADMISSION_BYPASS] === true;
        const deployTarget = this.#validateDeployTarget(
            args[INTERNAL_DEPLOY_TARGET],
        );
        const redeployOnly = this.#validateRedeployOnly(
            args[INTERNAL_REDEPLOY_ONLY],
            deployTarget,
        );
        if (!skipAdmission) assertActorEmailVerified(actor, this.config);
        const workerName = String(args.workerName ?? '').toLowerCase();
        const filePath = String(args.filePath ?? '');
        // `effectiveApp`, not `app`: a token an app issued carries no app of
        // its own, and reading it as "no app" is what drops the deploy into
        // the account-scoped branch below.
        const appId = args.appId || actor.effectiveApp?.uid;
        if (!workerName)
            throw new HttpError(400, 'Missing `workerName`', {
                legacyCode: 'bad_request',
            });
        // A deploy target may carry its source instead, in which case there
        // is no file to name.
        if (!filePath && deployTarget?.source === undefined)
            throw new HttpError(400, 'Missing `filePath`', {
                legacyCode: 'bad_request',
            });
        if (!WORKER_NAME_REGEX.test(workerName)) {
            throw new HttpError(
                400,
                'Worker name must be alphanumeric (plus _ and -)',
                { legacyCode: 'bad_request' },
            );
        }
        // A deploy target names its own script, so only a worker that becomes
        // a subdomain row is bound by the column's width.
        if (!deployTarget && workerName.length > WORKER_NAME_MAX_LENGTH) {
            throw new HttpError(
                400,
                `Worker name must be at most ${WORKER_NAME_MAX_LENGTH} characters`,
                { legacyCode: 'bad_request' },
            );
        }
        this.#rejectReserved(workerName);
        const subdomainName = `${WORKER_SUBDOMAIN_PREFIX}${workerName}`;

        // Authorization runs ahead of the infrastructure check so "you may not
        // target that app" / "that name is taken" don't hide behind a 503 on
        // installs without Cloudflare configured. Both are reads — nothing is
        // written before #requireCfConfig. Started together; awaited in order
        // so the errors keep their precedence.
        // A deploy target names its own script, so `workerName` never becomes a
        // subdomain and cannot collide with one somebody else owns.
        const pendingExistingSub = awaitLater(
            deployTarget
                ? Promise.resolve(null)
                : this.stores.subdomain.getBySubdomain(subdomainName),
        );
        const pendingWorkerCount = awaitLater(
            this.config.events?.userHandlers === true ||
                skipAdmission ||
                deployTarget
                ? Promise.resolve(0)
                : this.stores.subdomain.countByUserIdAndPrefix(
                      actor.user.id,
                      WORKER_SUBDOMAIN_PREFIX,
                  ),
        );
        const requestedApp = redeployOnly
            ? null
            : await this.#resolveWorkerAppBinding(actor, appId);
        const existingSub = await pendingExistingSub;
        if (existingSub) {
            await this.#checkWorkerWriteAccess(
                existingSub,
                actor,
                409,
                'Worker name is already in use',
                'conflict',
            );
        }
        if (
            redeployOnly &&
            (!existingSub ||
                String(existingSub.uuid) !== redeployOnly.uuid ||
                appOwnerOf(existingSub) !== redeployOnly.appOwner)
        ) {
            throw workerNotFound();
        }
        // A redeploy-only create keeps the row's binding, so the code never
        // gets a token wider than the one it had. A row whose app is gone is
        // going with it.
        const rowAppOwner = existingSub ? appOwnerOf(existingSub) : null;
        let boundApp = requestedApp;
        if (redeployOnly && rowAppOwner !== null) {
            const app = await this.#liveApp(rowAppOwner);
            if (!app) throw workerNotFound();
            boundApp = { uid: app.uid, id: app.id, name: app.name ?? null };
        }
        // The owner redeploying with no app moves the worker to the account.
        const unbinds =
            !!existingSub && !redeployOnly && !boundApp && rowAppOwner !== null;

        this.#requireCfConfig();

        // With user scopes on, a new worker is one more rented unit under the
        // plan's cap, and redeploying an existing worker is never refused.
        // Deploy targets create no worker row and are bounded by their caller.
        if (this.config.events?.userHandlers === true) {
            if (!skipAdmission && !deployTarget && !existingSub) {
                await assertRentedUnitRoom(
                    {
                        stores: this.stores,
                        metering: this.services.metering,
                    },
                    actor,
                );
            }
        } else {
            if ((await pendingWorkerCount) >= MAX_WORKERS_PER_USER) {
                throw new HttpError(
                    403,
                    `Worker limit reached (max ${MAX_WORKERS_PER_USER})`,
                    { legacyCode: 'forbidden' },
                );
            }
        }

        // Read source file. loadFileInput runs the read-ACL check internally
        // before pulling bytes from S3. Generated source skips all of it:
        // there is no file, so there is nothing to authorize a read of.
        const loaded =
            deployTarget?.source === undefined
                ? await loadFileInput(
                      {
                          fsEntry: this.stores.fsEntry,
                          s3Object: this.stores.s3Object,
                      },
                      this.services.fs,
                      actor,
                      filePath,
                      { maxBytes: MAX_SOURCE_SIZE },
                  )
                : null;
        // A worker is redeployed from its file as the worker's owner, so a
        // file someone else owns would let them swap the code it runs.
        if (loaded?.fsEntry && loaded.fsEntry.userId !== actor.user.id) {
            throw new HttpError(
                403,
                'A worker can only be deployed from a file you own',
                { legacyCode: 'forbidden' },
            );
        }

        // Before any token is minted: the row, and the binding the deploy
        // keeps or leaves, must still be there. Leaving an app happens on the
        // primary, so a row its app's delete already took is never redeployed
        // with an account token.
        if (existingSub) {
            if (
                unbinds &&
                !(await this.stores.subdomain.setAppOwner(
                    String(existingSub.uuid),
                    null,
                    { userId: actor.user.id, from: rowAppOwner },
                ))
            ) {
                throw workerNotFound();
            }
            const updated = await this.stores.subdomain.update(
                String(existingSub.uuid),
                {
                    root_dir_id: loaded?.fsEntry?.sqlId ?? null,
                    preamble_version: preambleVersion,
                },
                {
                    userId: actor.user.id,
                    ...(redeployOnly ? { appOwner: rowAppOwner } : {}),
                },
            );
            if (!updated && redeployOnly) throw workerNotFound();
            if (!updated) {
                throw new HttpError(409, 'Worker name is already in use', {
                    legacyCode: 'conflict',
                });
            }
        }

        // If tied to an app, get an app-scoped worker token. Worker tokens
        // use `kind='worker'` so they don't collide with any interactive
        // `kind='app'` session for the same (user, app); the long expiry
        // (WORKER_WINDOW_SECONDS) means the worker doesn't have to re-mint
        // on a clock cadence.
        let authorization: string | undefined = undefined;
        const appOwnerId = boundApp?.id;
        const omitOwnerToken = deployTarget?.omitOwnerToken === true;
        // The token is bound to the row it deploys under, which a new worker
        // only gets further down, so its uuid is picked here.
        const workerUid = deployTarget
            ? undefined
            : existingSub
              ? String(existingSub.uuid)
              : uuidv4();
        if (boundApp && !omitOwnerToken) {
            authorization = await this.services.auth.createWorkerAppToken(
                actor,
                boundApp.uid,
                workerName,
                {
                    workerUid,
                    workerSiteUid: deployTarget?.siteUid,
                    workerSite: deployTarget?.siteSubdomain,
                },
            );
        }
        if (!authorization && !omitOwnerToken) {
            // Fall back to a user-scoped worker token (no app binding).
            // Same kind='worker' row + long expiry as the app-scoped
            // branch above; (user, worker_name) is the unique key.
            const userRow = await this.stores.user.getById(actor.user.id!);
            if (!userRow)
                throw new HttpError(500, 'User not found', {
                    legacyCode: 'internal_error',
                });
            const session = await this.services.auth.createWorkerSessionToken(
                actor,
                userRow,
                workerName,
                {},
                {
                    workerUid,
                    workerSiteUid: deployTarget?.siteUid,
                    workerSite: deployTarget?.siteSubdomain,
                },
            );
            authorization = session.token;
        }

        const sourceCode =
            deployTarget?.source ?? loaded!.buffer.toString('utf-8');

        // Create subdomain entry
        if (deployTarget) {
            // Deliberately no row: the script's identity comes from the caller,
            // which can recompute it whenever it needs to. A row here would be
            // a second copy of that identity to keep in sync with the source
            // file, which is the thing this path exists to avoid.
        } else if (existingSub) {
            // Updated above, before the token.
        } else {
            if (!loaded?.fsEntry?.sqlId)
                throw new HttpError(400, `Invalid file recieved!`, {
                    legacyCode: 'bad_request',
                });
            // The name check above is a check-then-insert, and its read can
            // come from cache or a replica, so a name claimed in between only
            // gets caught by the unique index. Same conflict as the check
            // answers, learned a moment later - report it the same way rather
            // than letting the driver error escape as a 500.
            try {
                await this.stores.subdomain.create({
                    uuid: workerUid,
                    userId: actor.user.id!,
                    subdomain: subdomainName,
                    rootDirId: loaded.fsEntry.sqlId,
                    appOwner: appOwnerId,
                    preambleVersion,
                });
            } catch (err) {
                if (!isUniqueViolation(err)) throw err;
                throw new HttpError(409, 'Worker name is already in use', {
                    legacyCode: 'conflict',
                });
            }
            // Announced against the row rather than the deploy: the row is
            // what makes the worker ours to keep, and it outlives a failed
            // deploy. Awaited so a listener has settled before the caller is
            // told the worker exists; one that throws is logged and ignored.
            await this.clients.event.emitAndWait(
                'worker.create',
                { actor, workerName },
                {},
            );
        }

        // AppData is keyed by the app the worker authenticates as, so the
        // directory has to follow the binding rather than the caller. Nothing
        // to hold when the source did not come from a file.
        if (boundApp && loaded) {
            await this.services.fs.mkdir(actor.user.id!, {
                path: appDataRootPath(actor.user.username, boundApp.uid),
                createMissingParents: true,
            });
        }

        // Deploy to Cloudflare
        const runtime = deployTarget?.runtime ?? 'router';
        const runtimePreamble = preambles[runtime];
        if (!runtimePreamble)
            throw new HttpError(
                503,
                `Worker runtime '${runtime}' is not built`,
                { legacyCode: 'response_timeout' },
            );
        let cfResult: Record<string, unknown>;
        try {
            cfResult = await this.#cfDeploy(
                deployTarget?.scriptName ?? workerName,
                authorization,
                runtimePreamble.source + sourceCode,
                deployTarget,
            );
        } catch (err) {
            if (unbinds)
                await this.#undoUnbind(
                    existingSub!,
                    rowAppOwner!,
                    workerName,
                    actor.user.id,
                );
            throw err;
        }
        if (unbinds && cfResult.success !== true)
            await this.#undoUnbind(
                existingSub!,
                rowAppOwner!,
                workerName,
                actor.user.id,
            );
        if (redeployOnly && existingSub && cfResult.success === true)
            await this.#undoRedeployOfDeletedRow(
                existingSub,
                workerName,
                actor.user.id,
            );
        if (unbinds && cfResult.success === true) {
            // The row left its app before the token; revoke that app's
            // session now that the account one is live.
            await this.services.auth.deleteWorkerSessionsByName(
                workerName,
                actor.user.id,
                { exceptAppUid: null },
            );
        } else if (existingSub && cfResult.success === true) {
            await this.#rebindAfterDeploy(existingSub, actor, workerName, {
                appOwner: appOwnerId ?? null,
                appUid: boundApp?.uid ?? null,
            });
        }
        // The app the worker's token acts as: its KV, AppData, notifications
        // and pushes are that app's.
        return {
            ...cfResult,
            app_uid: boundApp?.uid ?? null,
            app_name: boundApp?.name ?? null,
        };
    }

    /** Tear down the caller's worker; a refused edge delete is a 502. */
    async destroy(args: Record<string, unknown>): Promise<unknown> {
        const actor = requireContextUserActor();
        assertActorEmailVerified(actor, this.config);
        const workerName = String(args.workerName ?? '').toLowerCase();
        if (!workerName)
            throw new HttpError(400, 'Missing `workerName`', {
                legacyCode: 'bad_request',
            });

        // Same ordering as create: resolve who owns the worker before
        // reporting on the deploy backend.
        const subdomainName = `${WORKER_SUBDOMAIN_PREFIX}${workerName}`;
        const row = await this.stores.subdomain.getBySubdomain(subdomainName);
        if (!row)
            throw new HttpError(404, 'Worker not found', {
                legacyCode: 'not_found',
            });
        await this.#checkWorkerWriteAccess(
            row,
            actor,
            403,
            'This is not your worker',
            'forbidden',
        );

        this.#requireCfConfig();

        await this.#teardown(row, { userId: actor.user.id });
        // Stable regardless of the edge body: puter.js needs `result` truthy.
        return {
            success: true,
            errors: [],
            messages: [],
            result: { id: workerName },
        };
    }

    /** Operator teardown by row uuid: no actor, no ownership check. */
    async [INTERNAL_ADMIN_DESTROY](input: {
        uuid: string;
    }): Promise<AdminDestroyResult> {
        const uuid = String(input?.uuid ?? '');
        const row = uuid
            ? await this.stores.subdomain.getByUuid(uuid, { primary: true })
            : null;
        const subdomain = String(row?.subdomain ?? '');
        if (!row || !subdomain.startsWith(WORKER_SUBDOMAIN_PREFIX))
            throw new HttpError(404, 'Worker not found', {
                legacyCode: 'not_found',
            });

        this.#requireCfConfig();

        await this.#teardown(row);
        return {
            subdomain,
            userId: Number(row.user_id),
            workerName: subdomain.slice(WORKER_SUBDOMAIN_PREFIX.length),
        };
    }

    /**
     * A redeploy under a different app (or none) moves the row to the app the
     * new token acts as, so the listing, hot-reload and `create()` agree, and
     * revokes the session the old binding ran on. Only once the new script is
     * live: a failed redeploy leaves the old one running on its old token.
     */
    async #rebindAfterDeploy(
        row: SubdomainRow,
        actor: Actor & { user: { id: number } },
        workerName: string,
        next: { appOwner: number | null; appUid: string | null },
    ): Promise<void> {
        const current =
            row.app_owner === null || row.app_owner === undefined
                ? null
                : Number(row.app_owner);
        if (current === next.appOwner) return;
        await this.stores.subdomain.setAppOwner(
            String(row.uuid),
            next.appOwner,
            { userId: actor.user.id },
        );
        await this.services.auth.deleteWorkerSessionsByName(
            workerName,
            actor.user.id,
            { exceptAppUid: next.appUid },
        );
    }

    /** Script, sessions, then row: a failed step leaves the row for a retry. */
    async #teardown(
        row: SubdomainRow,
        { userId }: { userId?: number } = {},
    ): Promise<void> {
        const subdomain = String(row.subdomain);
        const workerName = subdomain.slice(WORKER_SUBDOMAIN_PREFIX.length);
        await this.#takeDownScript(workerName);
        await this.services.auth.deleteWorkerSessionsByName(
            workerName,
            Number(row.user_id),
        );
        await this.stores.subdomain.deleteByUuid(row.uuid, { userId });
        this.#tornDown.set(row.uuid, true);
        // A redeploy that read the row before it went may have uploaded the
        // script again since the first delete.
        try {
            await this.#takeDownScript(workerName);
        } catch (err) {
            console.warn(
                `[workers] second delete of ${workerName} failed`,
                err instanceof Error ? err.message : err,
            );
        }
        try {
            this.clients.event.emit(
                'subdomain.delete',
                { subdomain, uid: row.uuid, userId: Number(row.user_id) },
                {},
            );
        } catch {
            // Non-critical.
        }
        await this.#releaseSandboxApp(row, workerName);
    }

    /**
     * Delete the `sandbox-<name>` app puter.js made for this worker, so the
     * next owner of the worker name can make their own. Only when nothing else
     * runs as it: deleting an app cascades to every row bound to it.
     */
    async #releaseSandboxApp(
        row: SubdomainRow,
        workerName: string,
    ): Promise<void> {
        if (row.app_owner === null || row.app_owner === undefined) return;
        try {
            const app = await this.stores.app.getById(Number(row.app_owner));
            if (
                !app ||
                app.protected ||
                app.name !== `${SANDBOX_APP_PREFIX}${workerName}` ||
                Number(app.owner_user_id) !== Number(row.user_id) ||
                !isWorkerSandboxUrl(app.index_url)
            )
                return;
            const stillBound = await this.stores.subdomain.listAppCascade({
                appId: Number(app.id),
            });
            if (stillBound.length > 0) return;
            await this.stores.app.delete(Number(app.id));
            this.clients.event.emit(
                'app.changed',
                {
                    app_uid: app.uid,
                    app: null,
                    old_app: app,
                    action: 'deleted',
                },
                {},
            );
        } catch (e) {
            console.error(
                `[workers] sandbox app cleanup failed for ${workerName}`,
                e,
            );
        }
    }

    async getFilePaths(args: Record<string, unknown>): Promise<unknown> {
        const actor = requireContextUserActor();
        const workerName = args.workerName as string | undefined;

        const limit = normalizeLimit(args.limit, { cap: 5000 });
        const offset = normalizeOffset(args.offset);
        const hasCursor = Object.prototype.hasOwnProperty.call(args, 'cursor');
        const afterId = openIdCursor(
            args.cursor as string | null | undefined,
            this.config.jwt_secret_v2,
            { strict: true },
        );
        if (afterId !== null && offset !== undefined) {
            throw new HttpError(400, 'cursor and offset cannot be combined', {
                legacyCode: 'bad_request',
            });
        }
        const includeTotal = args.includeTotal === true;
        const paginated =
            hasCursor ||
            limit !== undefined ||
            offset !== undefined ||
            includeTotal;
        const pageSize = limit ?? 500;

        // An app sees the workers it deployed under itself and under the apps
        // it created (the sandboxed ones) — the same set it may manage.
        const managedAppIds = actor.effectiveApp
            ? await this.#managedAppIds(actor)
            : undefined;

        let rows: SubdomainRow[];
        let cursor: string | undefined;
        if (typeof workerName === 'string' && workerName.length > 0) {
            const sub = await this.stores.subdomain.getBySubdomain(
                `${WORKER_SUBDOMAIN_PREFIX}${workerName}`,
            );
            rows = sub ? [sub] : [];
        } else {
            rows = await this.stores.subdomain.listByUserIdAndPrefix(
                actor.user.id,
                WORKER_SUBDOMAIN_PREFIX,
                {
                    ...(managedAppIds ? { appIds: managedAppIds } : {}),
                    ...(paginated
                        ? {
                              limit: pageSize + 1,
                              offset,
                              afterId: afterId ?? undefined,
                          }
                        : {}),
                },
            );
            if (paginated && rows.length > pageSize) {
                rows = rows.slice(0, pageSize);
                cursor = sealCursor(
                    { id: Number(rows[rows.length - 1]!.id) },
                    this.config.jwt_secret_v2,
                );
            }
        }

        // Make sure the user only sees their own workers
        rows = rows.filter((r) => {
            return r.user_id === actor.user.id;
        });
        if (managedAppIds) {
            rows = rows.filter((r) => {
                return (
                    r.app_owner !== null &&
                    r.app_owner !== undefined &&
                    managedAppIds.includes(Number(r.app_owner))
                );
            });
        }

        const rootDirIds = rows
            .map((r) => r.root_dir_id)
            .filter((id): id is number => typeof id === 'number');
        const appOwnerIds = rows
            .map((r) => r.app_owner)
            .filter((id): id is number => typeof id === 'number');
        // Together, but awaited in order so an entries failure still wins.
        const pendingApps = awaitLater(this.stores.app.getByIds(appOwnerIds));
        const entriesById =
            await this.stores.fsEntry.getEntriesByIds(rootDirIds);
        const appsById = await pendingApps;

        const items = rows.map((r) => {
            const name =
                String(r.subdomain ?? '')
                    .split('.')
                    .pop() ?? '';
            let file_path = null;
            let file_uid = null;
            if (typeof r.root_dir_id === 'number') {
                const loaded = entriesById.get(r.root_dir_id);
                file_path = loaded?.path;
                file_uid = loaded?.uuid;
            }
            const loadedApp =
                typeof r.app_owner === 'number'
                    ? appsById.get(r.app_owner)
                    : undefined;
            return {
                name,
                url: `https://${name}.puter.work`,
                file_path,
                file_uid,
                app_uid: loadedApp?.uid ?? null,
                app_name: loadedApp?.name ?? null,
                created_at: r.ts
                    ? new Date(r.ts as string).toISOString()
                    : null,
            };
        });

        if (!paginated) return items;

        let total: number | undefined;
        if (includeTotal) {
            total = await this.stores.subdomain.countByUserIdAndPrefix(
                actor.user.id,
                WORKER_SUBDOMAIN_PREFIX,
                managedAppIds ? { appIds: managedAppIds } : {},
            );
        }

        return {
            items,
            ...(cursor ? { cursor } : {}),
            ...(total !== undefined ? { total } : {}),
        };
    }

    async getLoggingUrl(): Promise<string | null> {
        return this.#workerConfig().loggingUrl ?? null;
    }

    // -- Cloudflare API ----------------------------------------------

    async #cfDeploy(
        workerName: string,
        authorization: string | undefined,
        code: string,
        target?: InternalDeployTarget,
    ): Promise<Record<string, unknown>> {
        const secrets = Object.entries(target?.secrets ?? {});
        if (this.#useLocalWorkerd) {
            // Events workers get their own registry key so they can never
            // resolve on the public local-worker host or collide with an
            // ordinary worker's name — see `cfCallLocal`.
            if (target?.runtime === 'events') {
                return this.services.localworkerservice.cfDeployLocalEvents(
                    workerName,
                    authorization,
                    code,
                    Object.fromEntries(secrets),
                );
            }
            return this.services.localworkerservice.cfDeployLocal(
                workerName,
                authorization,
                code,
                Object.fromEntries(secrets),
            );
        }
        const cfg = this.#workerConfig();
        const metadata = JSON.stringify({
            body_part: 'swCode',
            compatibility_flags: WORKER_COMPATIBILITY_FLAGS,
            compatibility_date: WORKER_COMPATIBILITY_DATE,
            ...(target?.tags ? { tags: target.tags } : {}),
            ...(target?.cpuMs ? { limits: { cpu_ms: target.cpuMs } } : {}),
            bindings: [
                // A script deployed without a token gets no binding at all,
                // rather than an empty one for its code to find.
                ...(authorization === undefined
                    ? []
                    : [
                          {
                              type: 'secret_text',
                              name: 'puter_auth',
                              text: authorization,
                          },
                      ]),
                ...secrets.map(([name, text]) => ({
                    type: 'secret_text',
                    name,
                    text,
                })),
                {
                    type: 'plain_text',
                    name: 'puter_endpoint',
                    text: cfg.internetExposedUrl ?? 'https://api.puter.com',
                },
            ],
        });

        const form = new FormData();
        form.append('metadata', metadata);
        form.append(
            'swCode',
            new Blob([code], { type: 'application/javascript' }),
        );

        const res = await fetch(
            `${this.#deployBaseUrl(target)}/scripts/${workerName}/`,
            {
                method: 'PUT',
                headers: { Authorization: `Bearer ${cfg.XAUTHKEY}` },
                body: form,
                // A hung deploy backend must never pin `#inFlight` forever —
                // this is the ceiling on how long that can hold a script name.
                signal: AbortSignal.timeout(30_000),
            },
        );
        const json = (await res.json()) as {
            success?: boolean;
            errors?: Array<{ code?: unknown; message: string }>;
        };

        if (json.success) {
            return {
                success: true,
                errors: [],
                // A caller that named the script also owns how it is reached;
                // the per-worker subdomain below is not where it answers.
                url: target ? null : `https://${workerName}.puter.work`,
            };
        }

        // Parse Cloudflare error stack traces to adjust for preamble offset
        const errors = (json.errors ?? []).map((e) => {
            const lines = e.message.split('\n');
            const header = lines.shift() ?? '';
            const adjusted = lines.map((line) => {
                if (line.includes('at worker.js:')) {
                    const [before, after] = line.split('at worker.js:');
                    const positions = after.split(':');
                    positions[0] = String(
                        Number(positions[0]) -
                            (preambles[target?.runtime ?? 'router']
                                ?.lineCount ?? 0),
                    );
                    return `${before}at worker.js:${positions.join(':')}`;
                }
                return line;
            });
            return `${header}\n${adjusted.join('\n')}`;
        });
        return {
            success: false,
            errors,
            url: null,
            ...(isScriptRejection(res.status, json.errors ?? [])
                ? { [DEPLOY_SCRIPT_REJECTED]: true }
                : {}),
        };
    }

    /** Edge delete: success or code 10007 resolves, anything else refuses. */
    async #cfDelete(workerName: string): Promise<Record<string, unknown>> {
        if (this.#useLocalWorkerd) {
            return withTimeout(
                this.services.localworkerservice.cfDeleteLocal(workerName),
                CF_DELETE_TIMEOUT_MS,
            );
        }
        const cfg = this.#workerConfig();
        const res = await fetch(`${this.#cfBaseUrl}/scripts/${workerName}/`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${cfg.XAUTHKEY}` },
            signal: AbortSignal.timeout(CF_DELETE_TIMEOUT_MS),
        });
        let json: {
            success?: unknown;
            errors?: Array<{ code?: unknown; message?: unknown }>;
        } = {};
        try {
            json = (await res.json()) ?? {};
        } catch {
            // No usable body; the status decides.
        }
        if (res.ok && json.success !== false) return json;
        const errors = Array.isArray(json.errors) ? json.errors : [];
        if (errors.some((e) => Number(e?.code) === CF_SCRIPT_NOT_FOUND_CODE))
            return { success: true, errors: [], result: null };
        const first = errors[0]?.message;
        throw new WorkerTakedownRefusedError(
            res.status,
            typeof first === 'string' ? first : undefined,
        );
    }

    /** Refusal is 502, timeout or transport 504; edge text is only logged. */
    async #takeDownScript(workerName: string): Promise<void> {
        try {
            await this.#cfDelete(workerName);
        } catch (err) {
            if (err instanceof WorkerTakedownRefusedError) {
                console.warn(
                    `[workers] edge refused delete of ${workerName}: ${err.message}`,
                );
                throw new HttpError(
                    502,
                    'Cloudflare refused to remove the script; nothing was deleted.',
                    {
                        legacyCode: 'worker_takedown_failed',
                        cause: err,
                        fields: { status: err.status },
                    },
                );
            }
            if (!isEdgeTransportError(err)) throw err;
            console.warn(
                `[workers] edge delete of ${workerName} did not complete`,
                err,
            );
            throw new HttpError(
                504,
                'The script delete did not complete; the worker is kept and a retry finishes it.',
                { legacyCode: 'worker_takedown_timeout', cause: err },
            );
        }
    }

    // -- Helpers ------------------------------------------------------

    /**
     * Only in-process code can supply a deploy target, so this is not a trust
     * boundary — it is a guard against a caller putting a path separator or a
     * space into a name that is about to be interpolated into a request URL,
     * where it would silently address something other than what was meant.
     */
    #validateRedeployOnly(
        redeploy: RedeployOnly | undefined,
        deployTarget: InternalDeployTarget | undefined,
    ): RedeployOnly | undefined {
        if (redeploy === undefined) return undefined;
        const valid =
            !deployTarget &&
            typeof redeploy?.uuid === 'string' &&
            (redeploy.appOwner === null || Number.isInteger(redeploy.appOwner));
        if (!valid) {
            throw new HttpError(500, 'Invalid internal redeploy', {
                legacyCode: 'internal_error',
            });
        }
        return redeploy;
    }

    /**
     * A deploy that was to move a worker off its app failed: the old script
     * still runs on its app token, so the account session goes and the row gets
     * its app back, unless the app is gone too.
     */
    async #undoUnbind(
        row: SubdomainRow,
        appOwner: number,
        workerName: string,
        userId: number,
    ): Promise<void> {
        const app = await this.#liveApp(appOwner);
        await this.services.auth.deleteWorkerSessionsByName(
            workerName,
            userId,
            { exceptAppUid: app?.uid },
        );
        if (!app) return;
        try {
            await this.stores.subdomain.setAppOwner(
                String(row.uuid),
                appOwner,
                {
                    userId,
                    from: null,
                },
            );
        } catch (err) {
            console.warn(
                `[workers] could not give ${workerName} its app back`,
                err instanceof Error ? err.message : err,
            );
        }
    }

    /** The app with this id, unless the primary agrees it's gone. */
    async #liveApp(appId: number) {
        return (
            (await this.stores.app.getById(appId)) ??
            (await this.stores.app.getByIdOnPrimary(appId))
        );
    }

    /**
     * A redeploy that raced a teardown can upload after the row is deleted.
     * Takes that script and its sessions down again and answers 404. A row
     * someone has since created under the name is left alone.
     */
    async #undoRedeployOfDeletedRow(
        row: SubdomainRow,
        workerName: string,
        userId: number,
    ): Promise<void> {
        const now = await this.stores.subdomain.getBySubdomain(
            String(row.subdomain),
            { primary: true },
        );
        if (now && String(now.uuid) === String(row.uuid)) return;
        if (!now) {
            await this.#takeDownScript(workerName);
            await this.services.auth.deleteWorkerSessionsByName(
                workerName,
                userId,
            );
        }
        throw workerNotFound();
    }

    #validateDeployTarget(
        target: InternalDeployTarget | undefined,
    ): InternalDeployTarget | undefined {
        if (!target) return undefined;
        const invalid =
            !WORKER_NAME_REGEX.test(target.scriptName) ||
            (target.namespace !== undefined &&
                !WORKER_NAME_REGEX.test(target.namespace)) ||
            Object.keys(target.secrets ?? {}).some(
                (name) => !WORKER_NAME_REGEX.test(name),
            );
        if (invalid) {
            throw new HttpError(500, 'Invalid internal deploy target', {
                legacyCode: 'internal_error',
            });
        }
        return target;
    }

    /**
     * Where scripts are written. The configured default is resolved once at
     * startup; a deploy target picks its own grouping per call, which is what
     * keeps its scripts out of the default one entirely.
     */
    #deployBaseUrl(target?: InternalDeployTarget): string {
        if (!target?.namespace) return this.#cfBaseUrl;
        const cfg = this.#workerConfig();
        return `${CF_BASE_URL}/${cfg.ACCOUNTID}/workers/dispatch/namespaces/${target.namespace}`;
    }

    #requireCfConfig(): void {
        const cfg = this.#workerConfig();
        if ((!cfg.XAUTHKEY || !cfg.ACCOUNTID) && !cfg.localServer) {
            throw new HttpError(503, 'Cloudflare Workers not configured', {
                legacyCode: 'response_timeout',
            });
        }
    }

    #rejectReserved(name: string): void {
        const reserved = this.config.reserved_words ?? [];
        if (reserved.includes(name)) {
            throw new HttpError(400, `Worker name '${name}' is reserved`, {
                legacyCode: 'bad_request',
            });
        }
    }

    async #checkWorkerWriteAccess(
        row: SubdomainRow,
        actor: Actor & { user: { id: number } },
        errorStatus: number,
        errorMessage: string,
        errorLegacyCode: LegacyErrorCodes,
    ): Promise<void> {
        const deny = () =>
            new HttpError(errorStatus, errorMessage, {
                legacyCode: errorLegacyCode,
            });

        if (Number(row.user_id) !== actor.user.id) throw deny();

        const app = actor.effectiveApp;
        if (!app) return;

        const actorAppId = app.id;
        const workerAppOwnerId =
            row.app_owner === null || row.app_owner === undefined
                ? null
                : Number(row.app_owner);
        if (!actorAppId || workerAppOwnerId === null) throw deny();
        if (workerAppOwnerId === actorAppId) return;

        // A worker bound to an app the caller created stays manageable by its
        // creator — otherwise an app could deploy a sandboxed worker and then
        // be locked out of redeploying or destroying it.
        if (!(await this.#appIsOwnedByActorApp(workerAppOwnerId, actor)))
            throw deny();
    }

    /**
     * The app a worker deployed by `actor` should authenticate as, or null for
     * a user-scoped worker. `requestedAppUid` is the caller-supplied binding
     * (`appId`), which defaults to the caller's own app.
     *
     * An app actor may name its own app, or an app it created for this user
     * (`apps.app_owner`) — the sandbox case, which gives each generated project
     * its own KV/AppData namespace. Root sessions keep their existing reach
     * over any app.
     */
    async #resolveWorkerAppBinding(
        actor: Actor & { user: { id: number } },
        requestedAppUid?: string,
    ): Promise<{ uid: string; id?: number; name: string | null } | null> {
        // Self-binding, either implicit or named. Not every actor shape carries
        // `app.id`, and none carries the name, so both come from the row.
        const ownApp = actor.effectiveApp;
        const selfBinding = async () => {
            const row = await this.stores.app.getByUid(ownApp!.uid);
            return {
                uid: ownApp!.uid,
                id: ownApp!.id ?? row?.id,
                name: row?.name ?? null,
            };
        };
        if (!requestedAppUid) {
            return ownApp ? await selfBinding() : null;
        }
        if (ownApp?.uid === requestedAppUid) {
            return await selfBinding();
        }

        const app = await this.stores.app.getByUid(requestedAppUid);
        if (!ownApp) {
            // Root session: unchanged: bind to whatever it names. An unknown
            // uid still mints a token, as it did before, and simply leaves the
            // subdomain row unowned by any app.
            return {
                uid: requestedAppUid,
                id: app?.id,
                name: app?.name ?? null,
            };
        }

        if (!app || !this.#isChildAppOfActor(app, actor)) {
            throw new HttpError(403, 'Cannot deploy worker for another app', {
                legacyCode: 'forbidden',
            });
        }
        return { uid: app.uid, id: app.id, name: app.name ?? null };
    }

    /** {@link #isChildAppOfActor} for an app known only by id. */
    async #appIsOwnedByActorApp(
        appId: number,
        actor: Actor & { user: { id: number } },
    ): Promise<boolean> {
        if (!actor.effectiveApp?.id) return false;
        const app = await this.stores.app.getById(appId);
        return !!app && this.#isChildAppOfActor(app, actor);
    }

    /**
     * Whether `app` is one the actor's app created for this same user. Mirrors
     * `AppDriver.#checkWriteAccess` — both halves matter: `app_owner` alone
     * would let an app reach a namesake row owned by a different user.
     */
    #isChildAppOfActor(
        app: { app_owner?: unknown; owner_user_id?: unknown },
        actor: Actor & { user: { id: number } },
    ): boolean {
        const ownApp = actor.effectiveApp;
        if (!ownApp?.id) return false;
        return (
            Number(app.app_owner) === Number(ownApp.id) &&
            Number(app.owner_user_id) === Number(actor.user.id)
        );
    }

    /**
     * App ids whose workers the caller may see and manage: its own, plus every
     * app it created for this user. Only meaningful for app actors — a root
     * session sees all of its own workers.
     */
    async #managedAppIds(
        actor: Actor & { user: { id: number } },
    ): Promise<number[]> {
        const ownApp = actor.effectiveApp;
        if (!ownApp?.id) return [];
        const children = await this.stores.app.list({
            appOwner: ownApp.id,
            ownerUserId: actor.user.id,
            limit: CHILD_APP_SCAN_LIMIT,
        });
        return [
            ownApp.id,
            ...children.map((app: { id: number }) => Number(app.id)),
        ];
    }

    #workerConfig(): NonNullable<typeof this.config.workers> {
        return this.config.workers ?? {};
    }

    // -- Hot-reload: auto-redeploy on source file write --------------
    //
    // When a user saves a JS file that's tied to a worker subdomain,
    // we redeploy it to Cloudflare automatically. This is what makes
    // "save file → live in prod" instant.
    //
    // This listens to backend FS lifecycle events rather than `outer.gui.*`
    // socket events. GUI events intentionally expose public UUID-shaped ids,
    // while worker subdomains are keyed to the numeric fsentries.id.

    #subscribeHotReload(): void {
        if (!this.#cfBaseUrl && !this.#useLocalWorkerd) return;
        // Idempotent: re-entry (e.g. a second onServerStart) must not stack
        // duplicate listeners — each duplicate would multiply redeploys on
        // every user's worker-source save.
        if (this.#hotReloadSubscribed) return;
        this.#hotReloadSubscribed = true;

        this.clients.event.on(
            'fs.write.file',
            (_key: string, data: unknown, meta: EventMetadata) => {
                void this.#handleSourceWrite(data, meta).catch((err) => {
                    console.error('[workers] hot-reload error', err);
                });
            },
        );
        this.clients.event.on(
            'fs.remove.node',
            (_key: string, data: unknown, meta: EventMetadata) => {
                void this.#handleSourceRemove(data, meta).catch((err) => {
                    console.error('[workers] source remove error', err);
                });
            },
        );
        this.clients.event.on(
            'fs.move.node',
            (_key: string, data: unknown, meta: EventMetadata) => {
                void this.#handleSourceMove(data, meta).catch((err) => {
                    console.error('[workers] source move error', err);
                });
            },
        );
        // A worker row deleted out from under the driver (e.g. with its
        // owner's account) still has a deployed script to take down.
        this.clients.event.on(
            'subdomain.delete',
            (
                _key: string,
                data: { subdomain?: unknown; uid?: unknown; userId?: number },
            ) => {
                const subdomain = String(data?.subdomain ?? '');
                if (!subdomain.startsWith(WORKER_SUBDOMAIN_PREFIX)) return;
                // Its own announcement: that row is already fully torn down.
                const uid = String(data?.uid ?? '');
                if (uid && this.#tornDown.has(uid)) {
                    this.#tornDown.delete(uid);
                    return;
                }
                const workerName = subdomain.slice(
                    WORKER_SUBDOMAIN_PREFIX.length,
                );
                void this.#cfDelete(workerName).catch((err) => {
                    console.warn(
                        `[workers] script cleanup failed for ${workerName}`,
                        err,
                    );
                });
                void this.services.auth
                    .deleteWorkerSessionsByName(workerName, Number(data.userId))
                    .catch((err) => {
                        console.warn(
                            `[workers] session cleanup failed for ${workerName}`,
                            err,
                        );
                    });
            },
        );
        // Awaited by the uninstall, so the rows are gone before it answers.
        this.clients.event.on(
            'app.uninstalled',
            async (
                _key: string,
                data: { userId?: number; appUid?: string },
            ) => {
                await this.#tearDownUninstalledAppWorkers(
                    Number(data?.userId),
                    String(data?.appUid ?? ''),
                );
            },
        );
        // A suspended owner's scripts come down and return when the
        // suspension lifts; the rows stay throughout.
        this.clients.event.on(
            'user.suspended',
            async (_key: string, data: { userId?: number }) => {
                try {
                    await this.#takeDownScriptsOf(Number(data?.userId));
                } catch (err) {
                    console.error('[workers] suspension takedown error', err);
                }
            },
        );
        this.clients.event.on(
            'user.unsuspended',
            async (_key: string, data: { userId?: number }) => {
                try {
                    await this.#redeployScriptsOf(Number(data?.userId));
                } catch (err) {
                    console.error('[workers] unsuspension redeploy error', err);
                }
            },
        );
    }

    /**
     * Delete the workers an app the user uninstalled (and the apps it made
     * under their account) runs there, rows included: a redeploy reads the
     * row's app and would mint that app a token again. Workers bound to an app
     * the user owns are their own and stay.
     */
    async #tearDownUninstalledAppWorkers(
        userId: number,
        appUid: string,
    ): Promise<void> {
        if (!userId || !appUid) return;
        const app = await this.stores.app.getByUid(appUid);
        if (!app || Number(app.owner_user_id) === userId) return;
        const appUids = await this.stores.app.listOwnedDescendantUids(
            userId,
            appUid,
        );
        const apps = await this.stores.app.getByUids(appUids);
        const appIds = [...apps.values()].map((a) => Number(a.id));
        let afterId: number | undefined;
        for (;;) {
            const page = await this.stores.subdomain.listByUserIdAndPrefix(
                userId,
                WORKER_SUBDOMAIN_PREFIX,
                { appIds, limit: SUSPENSION_PAGE, afterId },
            );
            await runWithConcurrencyLimit(
                page,
                SUSPENSION_CONCURRENCY,
                async (row) => {
                    try {
                        await this.#teardown(row, { userId });
                    } catch (err) {
                        // Its token is already revoked; the row is what a
                        // redeploy reads. The announcement retries the script.
                        console.warn(
                            `[workers] uninstall teardown of ${row.subdomain} fell back to removing its row`,
                            err,
                        );
                        await this.stores.subdomain.deleteByUuid(row.uuid, {
                            userId,
                        });
                        this.clients.event.emit(
                            'subdomain.delete',
                            {
                                subdomain: String(row.subdomain),
                                uid: row.uuid,
                                userId,
                            },
                            {},
                        );
                    }
                },
            );
            if (page.length < SUSPENSION_PAGE) return;
            afterId = Number(page[page.length - 1]!.id);
        }
    }

    /** Every worker row the user owns, a page at a time. */
    async #workerRowsOf(userId: number): Promise<SubdomainRow[]> {
        const rows: SubdomainRow[] = [];
        let afterId: number | undefined;
        for (;;) {
            const page = await this.stores.subdomain.listByUserIdAndPrefix(
                userId,
                WORKER_SUBDOMAIN_PREFIX,
                { limit: SUSPENSION_PAGE, afterId },
            );
            rows.push(...page);
            if (page.length < SUSPENSION_PAGE) return rows;
            afterId = Number(page[page.length - 1]!.id);
        }
    }

    /** Remove the user's deployed scripts, keeping their rows. */
    async #takeDownScriptsOf(userId: number): Promise<void> {
        const rows = await this.#workerRowsOf(userId);
        await runWithConcurrencyLimit(
            rows,
            SUSPENSION_CONCURRENCY,
            async (row) => {
                const workerName = String(row.subdomain).slice(
                    WORKER_SUBDOMAIN_PREFIX.length,
                );
                try {
                    await this.#cfDelete(workerName);
                } catch (err) {
                    console.warn(
                        `[workers] suspension takedown failed for ${workerName}`,
                        err,
                    );
                }
            },
        );
    }

    /** Deploy the user's workers again from their source files. */
    async #redeployScriptsOf(userId: number): Promise<void> {
        // The local runtime deploys a worker from source on its next request.
        if (this.#useLocalWorkerd) return;
        const rows = await this.#workerRowsOf(userId);
        const sources = await this.stores.fsEntry.getEntriesByIds(
            rows
                .map((row) => row.root_dir_id)
                .filter((id): id is number => typeof id === 'number'),
        );
        await runWithConcurrencyLimit(
            [...sources.values()],
            SUSPENSION_CONCURRENCY,
            (entry) => this.#deploySource(entry, { notify: false }),
        );
    }

    async #handleSourceWrite(
        data: unknown,
        meta: EventMetadata,
    ): Promise<void> {
        const metaObj =
            meta && typeof meta === 'object'
                ? (meta as Record<string, unknown>)
                : {};
        // Only run on the local node — incoming broadcast writes shouldn't trigger a re-deploy
        if (metaObj.from_outside) return;

        const entry = this.#extractFsEntryFromEvent(data);
        if (!entry || entry.isDir) return;

        if (!entry.workers?.length) return;
        const running = this.#sourceReloads.get(entry.uuid);
        if (running) {
            running.latest = entry;
            return running.promise;
        }
        const state = {
            latest: entry as FSEntry | null,
            promise: Promise.resolve(),
        };
        this.#sourceReloads.set(entry.uuid, state);
        state.promise = (async () => {
            try {
                while (state.latest) {
                    const latest = state.latest;
                    state.latest = null;
                    try {
                        await this.#deploySource(latest);
                    } catch (error) {
                        if (!state.latest) throw error;
                        console.error('[workers] hot-reload error', error);
                    }
                }
            } finally {
                this.#sourceReloads.delete(entry.uuid);
            }
        })();
        return state.promise;
    }

    async #deploySource(
        entry: FSEntry,
        { notify = true }: { notify?: boolean } = {},
    ): Promise<void> {
        const matched = await this.#listWorkerRowsForEntry(entry);
        if (matched.length === 0) return;

        // Every row deploys the same file as the same owner, so both are read
        // once. A failure here is reported against each row below.
        const pendingSource = awaitLater(
            (async () => {
                const ownerUser = await this.stores.user.getById(entry.userId);
                // A write by someone the file is shared with must not bring a
                // suspended owner's script back.
                if (!ownerUser || ownerUser.suspended) return null;
                const ownerActor = makeActor({ user: ownerUser });

                // Read the updated file content. `ownerActor` is the file's
                // owner from the originating write event, so the read-ACL
                // check inside loadFileInput will pass.
                const loaded = await loadFileInput(
                    {
                        fsEntry: this.stores.fsEntry,
                        s3Object: this.stores.s3Object,
                    },
                    this.services.fs,
                    ownerActor,
                    entry.path ?? entry.uuid, // prefer path, fall back to uuid
                    { maxBytes: MAX_SOURCE_SIZE },
                );
                return {
                    ownerUser,
                    ownerActor,
                    sourceCode: loaded.buffer.toString('utf-8'),
                };
            })(),
        );

        for (const row of matched) {
            const workerFullName = String(row.subdomain ?? '');
            if (!workerFullName.startsWith(WORKER_SUBDOMAIN_PREFIX)) continue;
            const workerName = workerFullName.slice(
                WORKER_SUBDOMAIN_PREFIX.length,
            );
            // Null until resolved, and for a worker bound to no app at all.
            let appUid: string | null = null;

            try {
                const source = await pendingSource;
                if (!source) continue;
                const { ownerUser, ownerActor, sourceCode } = source;

                // Mint a worker token for the redeploy. Idempotent on
                // (user, app_uid, worker_name) so a hot-reload reuses
                // the same row across reloads and the long-lived token
                // stays stable for the worker's whole lifetime.
                //
                // A null `app_owner` means the worker was never bound to
                // an app: a deleted app takes its rows with it, so this
                // row cannot be a binding that was lost.
                const appOwnerId = row.app_owner as number | null;
                let authorization: string;
                if (appOwnerId) {
                    const app = await this.stores.app.getById(appOwnerId);
                    if (!app) continue; // app gone
                    appUid = String(app.uid);
                    authorization =
                        await this.services.auth.createWorkerAppToken(
                            ownerActor,
                            app.uid,
                            workerName,
                            {
                                workerUid: row.uuid
                                    ? String(row.uuid)
                                    : undefined,
                            },
                        );
                } else {
                    const session =
                        await this.services.auth.createWorkerSessionToken(
                            ownerActor,
                            ownerUser,
                            workerName,
                            {},
                            {
                                workerUid: row.uuid
                                    ? String(row.uuid)
                                    : undefined,
                            },
                        );

                    authorization = session.token;
                }

                // Deploy
                const cfResult = (await this.#cfDeploy(
                    workerName,
                    authorization,
                    getWorkerPreamble() + sourceCode,
                )) as { success?: boolean; errors?: unknown[]; url?: string };

                if (cfResult.success && row.uuid) {
                    await this.stores.subdomain.update(
                        String(row.uuid),
                        { preamble_version: preambleVersion },
                        { userId: entry.userId },
                    );
                }

                if (notify) {
                    await this.#notifyUser(
                        entry.userId,
                        workerName,
                        cfResult,
                        appUid,
                    );
                }
            } catch (err) {
                console.warn(
                    `[workers] hot-reload deploy failed for ${workerName}`,
                    err,
                );
                if (notify) {
                    await this.#notifyUser(
                        entry.userId,
                        workerName,
                        { success: false, errors: [String(err)] },
                        appUid,
                    );
                }
            }
        }
    }

    async #handleSourceRemove(
        data: unknown,
        meta: EventMetadata,
    ): Promise<void> {
        const metaObj =
            meta && typeof meta === 'object'
                ? (meta as Record<string, unknown>)
                : {};
        if (metaObj.from_outside) return;

        const entry = this.#extractFsEntryFromEvent(data);
        if (!entry || entry.isDir) return;

        const matched = await this.#listWorkerRowsForEntry(entry, {
            deleted: true,
        });
        for (const row of matched) {
            await this.#deleteWorkerForSourceRow(row, entry.userId);
        }
    }

    async #handleSourceMove(data: unknown, meta: EventMetadata): Promise<void> {
        const metaObj =
            meta && typeof meta === 'object'
                ? (meta as Record<string, unknown>)
                : {};
        if (metaObj.from_outside) return;

        const entry = this.#extractFsEntryFromEvent(data);
        if (!entry || !this.#isTrashPath(entry.path)) return;

        const matched = entry.isDir
            ? await this.#listWorkerRowsUnderPath(entry.userId, entry.path)
            : await this.#listWorkerRowsForEntry(entry);
        for (const row of matched) {
            await this.#deleteWorkerForSourceRow(row, entry.userId);
        }
    }

    #extractFsEntryFromEvent(data: unknown): FSEntry | undefined {
        if (!data || typeof data !== 'object') return undefined;
        const event = data as Record<string, unknown>;
        for (const key of ['node', 'entry', 'target']) {
            const value = event[key];
            if (this.#isFsEntry(value)) {
                return value;
            }
        }
        return undefined;
    }

    #isFsEntry(value: unknown): value is FSEntry {
        if (!value || typeof value !== 'object') return false;
        const entry = value as Partial<FSEntry>;
        return (
            typeof entry.id === 'number' &&
            typeof entry.uuid === 'string' &&
            typeof entry.userId === 'number' &&
            typeof entry.path === 'string' &&
            typeof entry.isDir === 'boolean'
        );
    }

    /**
     * The entry already names the worker rows pointing at it, so a file no
     * worker is bound to (nearly every write) costs no query. The rows
     * themselves come from the primary: one deleted by cascade can outlive its
     * by-name cache entry. Once the entry is deleted, its FK has already set
     * those rows' `root_dir_id` to NULL.
     */
    async #listWorkerRowsForEntry(
        entry: FSEntry,
        { deleted = false }: { deleted?: boolean } = {},
    ): Promise<SubdomainRow[]> {
        const names = (entry.workers ?? []).map((worker) => worker.subdomain);
        if (names.length === 0) return [];
        const rowsByName = await this.stores.subdomain.getBySubdomains(names, {
            primary: true,
        });
        return [...rowsByName.values()].filter(
            (row) =>
                Number(row.user_id) === entry.userId &&
                (Number(row.root_dir_id) === entry.id ||
                    (deleted && row.root_dir_id == null)),
        );
    }

    async #listWorkerRowsUnderPath(
        userId: number,
        parentPath: string,
    ): Promise<SubdomainRow[]> {
        const workerSubs = await this.stores.subdomain.listByUserIdAndPrefix(
            userId,
            WORKER_SUBDOMAIN_PREFIX,
        );
        const rootDirIds = workerSubs
            .map((r) => r.root_dir_id)
            .filter((id): id is number => typeof id === 'number');
        const entriesById =
            await this.stores.fsEntry.getEntriesByIds(rootDirIds);
        return workerSubs.filter((row) => {
            const rootDirId = row.root_dir_id;
            if (typeof rootDirId !== 'number') return false;
            const entry = entriesById.get(rootDirId);
            return (
                entry?.path === parentPath ||
                entry?.path.startsWith(`${parentPath}/`)
            );
        });
    }

    #isTrashPath(entryPath: string): boolean {
        const parts = entryPath.split('/').filter(Boolean);
        return parts[1] === 'Trash';
    }

    async #deleteWorkerForSourceRow(
        row: SubdomainRow,
        userId: number,
    ): Promise<void> {
        const workerFullName = String(row.subdomain ?? '');
        if (!workerFullName.startsWith(WORKER_SUBDOMAIN_PREFIX)) return;
        const workerName = workerFullName.slice(WORKER_SUBDOMAIN_PREFIX.length);

        try {
            await this.#teardown(row, { userId });
        } catch (err) {
            console.warn(
                `[workers] source cleanup failed for ${workerName}`,
                err,
            );
        }
    }

    async #notifyUser(
        userId: number,
        workerName: string,
        result: { success?: boolean; errors?: unknown[]; url?: string },
        appUid: string | null,
    ): Promise<void> {
        try {
            const title = result.success
                ? `Successfully deployed https://${workerName}.puter.work`
                : `Failed to deploy ${workerName}! ${(result.errors ?? []).join(', ')}`;

            await this.services.notification.notify(
                [userId],
                { title },
                {
                    type: result.success
                        ? 'app.worker.deployed'
                        : 'app.worker.deployFailed',
                    appUid,
                },
            );
        } catch (err) {
            console.warn('[workers] notification create failed', err);
        }
    }
}
