import {
    Miniflare,
    RequestInit as MiniflareRequestInit,
    Response as MiniflareResponse,
} from 'miniflare';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { puterServices } from '..';
import { makeActor } from '../../core';
import { loadFileInput } from '../../drivers/util/fileInput';
import {
    getWorkerPreamble,
    WORKER_COMPATIBILITY_DATE,
    WORKER_COMPATIBILITY_FLAGS,
} from '../../drivers/workers/WorkerDriver';
import { puterStores } from '../../stores';
import type { SubdomainRow } from '../../stores/subdomain/SubdomainStore';
import { LayerInstances } from '../../types';
import { settleWithin } from '../../util/concurrency.js';
import { FINAL_FLUSH_TIMEOUT_MS } from '../../util/gracefulShutdown.js';
import { PuterService } from '../types';

const MAX_SOURCE_SIZE = 10 * 1024 * 1024; // 10 MB
// A deploy error carries the runtime's output, which the script controls.
const MAX_DEPLOY_ERROR_LENGTH = 2000;

// Each Miniflare instance holds a dedicated loopback port, so we can't keep
// every deployed worker resident indefinitely. Dispose a worker after this
// much inactivity; the next request lazily re-deploys it via cfCallLocal.
const WORKER_IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const IDLE_SWEEP_INTERVAL_MS = 60 * 1000; // sweep cadence
// A replaced instance keeps the requests it is serving for at most this long.
const REPLACED_INSTANCE_DRAIN_MS = 30 * 1000;

const activeWorkers = new Map<string, Miniflare>();
// Registry key -> last dispatch/deploy time (ms). Drives the idle sweep.
const lastAccess = new Map<string, number>();
// Worker name -> its first-request deploy, while that deploy is running.
const inflightColdStarts = new Map<string, Promise<boolean>>();
let idleSweepTimer: ReturnType<typeof setInterval> | null = null;
// Instances already disposed, which a failed redeploy must not put back.
const disposed = new WeakSet<Miniflare>();
// Instance -> requests it is still serving, response body included.
const inFlight = new Map<Miniflare, number>();
// Replaced instances still serving requests -> dispose that instance now.
const draining = new Map<Miniflare, () => Promise<void>>();

/** `body`, calling `done` once it is read to the end, cancelled or failed. */
const whenBodySettles = (
    body: ReadableStream<Uint8Array>,
    done: () => void,
): ReadableStream<Uint8Array> => {
    const reader = body.getReader();
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const { done: ended, value } = await reader.read();
                if (!ended) return controller.enqueue(value);
                done();
                controller.close();
            } catch (err) {
                done();
                controller.error(err);
            }
        },
        cancel(reason) {
            done();
            return reader.cancel(reason);
        },
    });
};

/**
 * Events workers are deployed under this prefix on the same maps ordinary
 * workers use, so `cfCallLocal` — which resolves a worker by hostname off the
 * plain name, before it ever checks a subdomain row — can never find one, and a
 * worker named the same as an events script cannot collide with it.
 */
const EVENTS_KEY_PREFIX = 'events:';
const eventsKey = (workerName: string): string =>
    `${EVENTS_KEY_PREFIX}${workerName}`;

/**
 * Miniflare ignores the strict-public flag, so local workers fetch through this
 * network instead: public addresses and this machine (where Puter's own hosts
 * live), but not link-local, where cloud metadata endpoints answer. The LAN is
 * opt-in via `workers.allowLanAccess`.
 */
const LINK_LOCAL_RANGE = '169.254.0.0/16';

// Miniflare gives the worker the Host of the URL it was asked for only on a
// request that carries this secret; without it the worker sees a loopback port.
const PROXY_SHARED_SECRET = randomBytes(16).toString('hex');

// In verbose mode the runtime writes a script's console calls and uncaught
// errors to stderr as info lines of its own. Every runtime line names a level.
const RUNTIME_LINE = /^[^\s:]+:\d+: (\w+): /;
const CONSOLE_LINE = /: info: console\.log\(\); message\(\) = (.*)$/;
const UNCAUGHT_LINE =
    /: info: uncaught exception; source = (.*?); stack = (.*)$/;

/** The arguments of one console call, as the runtime's JSON array of them. */
const formatConsoleArgs = (text: string): string => {
    try {
        return (JSON.parse(text) as unknown[])
            .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
            .join(' ');
    } catch {
        return text;
    }
};

/**
 * Prints a worker's console output and uncaught errors on the server console,
 * and drops the runtime's other info lines.
 */
const printWorkerOutput = (
    workerName: string,
    stdout: Readable,
    stderr: Readable,
): void => {
    const tag = `[worker:${workerName}]`;
    createInterface(stdout).on('line', (line) => console.log(tag, line));
    // Whether lines that follow belong to something printed: an error's stack.
    let printing = true;
    createInterface(stderr).on('line', (line) => {
        const header = RUNTIME_LINE.exec(line);
        if (header) printing = header[1] !== 'info';
        const logged = CONSOLE_LINE.exec(line);
        if (logged) {
            printing = true;
            // Each line of a multi-line message carries the worker's name.
            for (const part of formatConsoleArgs(logged[1]).split('\n')) {
                console.log(tag, part);
            }
            return;
        }
        const uncaught = UNCAUGHT_LINE.exec(line);
        if (uncaught) {
            printing = true;
            console.error(tag, uncaught[1], uncaught[2]);
            return;
        }
        if (printing) console.error(tag, line);
    });
};

export class LocalWorkerService extends PuterService {
    declare protected stores: LayerInstances<typeof puterStores>;
    declare protected services: LayerInstances<typeof puterServices>;
    async cfDeployLocal(
        workerName: string,
        authorization: string | undefined,
        code: string,
        extraBindings: Record<string, string> = {},
    ) {
        return this.#deploy(
            workerName,
            workerName,
            authorization,
            code,
            extraBindings,
        );
    }

    /** Same deploy, keyed so it never resolves as an ordinary worker. */
    async cfDeployLocalEvents(
        workerName: string,
        authorization: string | undefined,
        code: string,
        extraBindings: Record<string, string> = {},
    ) {
        return this.#deploy(
            eventsKey(workerName),
            workerName,
            authorization,
            code,
            extraBindings,
        );
    }

    async #deploy(
        key: string,
        workerName: string,
        authorization: string | undefined,
        code: string,
        extraBindings: Record<string, string>,
    ) {
        const previous = activeWorkers.get(key);
        try {
            const mf = new Miniflare({
                modules: false,
                name: workerName,
                compatibilityDate: WORKER_COMPATIBILITY_DATE,
                compatibilityFlags: WORKER_COMPATIBILITY_FLAGS,
                outboundService: {
                    network: {
                        allow: this.config.workers?.allowLanAccess
                            ? ['public', 'local', 'private']
                            : ['public', 'local'],
                        deny: [LINK_LOCAL_RANGE],
                        tlsOptions: { trustBrowserCas: true },
                    },
                },
                // Binds variables/secrets to the environment. A worker
                // deployed without a token gets no `puter_auth` at all, the
                // same as upstream.
                bindings: {
                    ...(authorization === undefined
                        ? {}
                        : { puter_auth: authorization }),
                    ...extraBindings,
                    puter_endpoint: this.config.api_base_url,
                },
                script: code,
                unsafeProxySharedSecret: PROXY_SHARED_SECRET,
                verbose: true,
                handleRuntimeStdio: (stdout: Readable, stderr: Readable) =>
                    printWorkerOutput(workerName, stdout, stderr),
            } as WorkerOptions);
            // Registered before the old instance goes, so a request never
            // finds the key empty mid-redeploy.
            activeWorkers.set(key, mf);
            this.#touch(key);
            // The runtime starts after construction. A script it can't load
            // fails here, and what was serving before goes back in place.
            try {
                await mf.ready;
            } catch (err) {
                if (activeWorkers.get(key) === mf) {
                    if (previous && !disposed.has(previous)) {
                        activeWorkers.set(key, previous);
                    } else {
                        activeWorkers.delete(key);
                    }
                } else {
                    // Replaced or deleted while it started, so nothing put
                    // `previous` back: it takes no new requests and goes too.
                    await this.#disposeReplaced(previous);
                }
                await this.#disposeInstance(mf);
                throw err;
            }
            await this.#disposeReplaced(previous);
            return {
                success: true,
                errors: [],
                url: this.#localWorkerUrl(workerName),
            };
        } catch (err) {
            // The runtime's message names what is wrong with the script.
            const message = err instanceof Error ? err.message : String(err);
            return {
                success: false,
                errors: [message.slice(0, MAX_DEPLOY_ERROR_LENGTH)],
                url: null,
            };
        }
    }

    /**
     * Local analogue of the production worker URL, matching the host the local
     * worker proxy dispatches on (`<name>.workers.puter.localhost`). Clients
     * rely on `create` returning a usable `url`.
     */
    #localWorkerUrl(workerName: string): string {
        const port = this.config.port ? `:${this.config.port}` : '';
        return `http://${workerName}.workers.puter.localhost${port}`;
    }
    async cfCallLocal(workerName: string, request: Request) {
        let mf = activeWorkers.get(workerName);
        if (!mf) {
            // Concurrent first requests share one deploy: a second one would
            // dispose the instance the first is being served by.
            let pending = inflightColdStarts.get(workerName);
            if (!pending) {
                pending = this.#coldStart(workerName);
                inflightColdStarts.set(workerName, pending);
            }
            let started = true;
            try {
                started = await pending;
            } finally {
                if (inflightColdStarts.get(workerName) === pending) {
                    inflightColdStarts.delete(workerName);
                }
            }
            mf = activeWorkers.get(workerName);
            if (!mf) {
                return started
                    ? new Response('subdomain not found', { status: 404 })
                    : new Response('worker failed to start', { status: 502 });
            }
        }
        // Mark activity so the idle sweep keeps this worker resident.
        this.#touch(workerName);
        const release = this.#hold(workerName, mf);
        try {
            // `request` is a WHATWG Request built by the local-worker proxy
            // middleware. Miniflare's `dispatchFetch(input, init)` needs us to coerce this
            const hasBody = request.body != null;
            // Compressing on the loopback hop buffers a streamed body inside
            // the runtime. Puter's own response applies the client's encoding.
            const headers = new Headers(request.headers);
            headers.set('accept-encoding', 'identity');
            headers.set('MF-Proxy-Shared-Secret', PROXY_SHARED_SECRET);
            // The fetch into the runtime sets a mode of its own; Miniflare
            // puts the client's back from this header.
            const fetchMode = request.headers.get('sec-fetch-mode');
            if (fetchMode) headers.set('MF-Sec-Fetch-Mode', fetchMode);
            const response = await mf.dispatchFetch(request.url, {
                method: request.method,
                headers: [...headers] as [string, string][],
                body: hasBody
                    ? (request.body as unknown as BodyInit)
                    : undefined,
                // `duplex: 'half'` is required by undici when body is a stream.
                ...(hasBody ? { duplex: 'half' } : {}),
                // The client follows a worker's redirect, as it does on the edge.
                redirect: 'manual',
            } as unknown as MiniflareRequestInit);
            if (!response.body) {
                release();
                return response;
            }
            // The request is in flight until its body has been read.
            return new MiniflareResponse(
                whenBodySettles(
                    response.body as unknown as ReadableStream<Uint8Array>,
                    release,
                ) as unknown as ConstructorParameters<
                    typeof MiniflareResponse
                >[0],
                {
                    status: response.status,
                    statusText: response.statusText,
                    headers: response.headers,
                },
            );
        } catch (err) {
            release();
            throw err;
        }
    }
    /**
     * Deploys a worker from its subdomain row, if it has one to serve. False
     * when it has one and the deploy failed.
     */
    async #coldStart(workerName: string): Promise<boolean> {
        const existingSub: SubdomainRow | null =
            await this.stores.subdomain.getBySubdomain(
                'workers.puter.' + workerName,
            );
        if (!existingSub) return true;
        // A suspended owner's worker answers as one that doesn't exist.
        const owner = await this.stores.user.getById(existingSub.user_id);
        if (owner?.suspended) return true;
        const [_, authorization, code] = await this.reconstructDeployArgs(
            workerName,
            existingSub,
        );
        return (await this.cfDeployLocal(workerName, authorization, code))
            .success;
    }

    /**
     * Dispatch into a resident worker without the subdomain-row lookup
     * `cfCallLocal` falls back to — `null` means "not deployed here", which is
     * the local stand-in for a dispatch-namespace miss. For workers that have
     * no row to be found by: events workers, which the caller redeploys and
     * retries.
     */
    async dispatchEventsWorker(request: Request): Promise<Response | null> {
        const workerName = new URL(request.url).host.split('.')[0];
        const key = eventsKey(workerName);
        const mf = activeWorkers.get(key);
        if (!mf) return null;
        this.#touch(key);
        const hasBody = request.body != null;
        return (await mf.dispatchFetch(request.url, {
            method: request.method,
            headers: [...request.headers] as [string, string][],
            body: hasBody ? (request.body as unknown as BodyInit) : undefined,
            // `duplex: 'half'` is required by undici when body is a stream.
            ...(hasBody ? { duplex: 'half' } : {}),
            // The caller gets the redirect itself; nothing here follows it.
            redirect: 'manual',
        } as unknown as MiniflareRequestInit)) as unknown as Response;
    }

    async cfDeleteLocal(workerName: string) {
        await this.#disposeWorker(workerName);
        // Mirror the Cloudflare delete response shape — puter.js checks
        // `result` to decide whether the delete succeeded.
        return {
            success: true,
            errors: [],
            messages: [],
            result: { id: workerName },
        };
    }

    // -- Idle lifecycle stuff

    /**
     * Counts a request against its instance. The returned release ends it,
     * once: the idle clock restarts and a replaced instance that has drained is
     * disposed.
     */
    #hold(key: string, mf: Miniflare): () => void {
        inFlight.set(mf, (inFlight.get(mf) ?? 0) + 1);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const left = (inFlight.get(mf) ?? 1) - 1;
            if (left > 0) {
                inFlight.set(mf, left);
                return;
            }
            inFlight.delete(mf);
            if (activeWorkers.get(key) === mf) lastAccess.set(key, Date.now());
            void draining.get(mf)?.();
        };
    }

    /** A replaced instance finishes the requests it has, then is disposed. */
    async #disposeReplaced(mf: Miniflare | undefined): Promise<void> {
        if (mf && inFlight.has(mf)) return this.#disposeWhenDrained(mf);
        await this.#disposeInstance(mf);
    }

    /** Disposes a replaced instance when its requests end, or at the deadline. */
    #disposeWhenDrained(mf: Miniflare): void {
        const disposeNow = () => {
            clearTimeout(deadline);
            draining.delete(mf);
            inFlight.delete(mf);
            return this.#disposeInstance(mf);
        };
        const deadline = setTimeout(disposeNow, REPLACED_INSTANCE_DRAIN_MS);
        deadline.unref?.();
        draining.set(mf, disposeNow);
    }

    #touch(workerName: string): void {
        lastAccess.set(workerName, Date.now());
        this.#ensureIdleSweep();
    }

    async #disposeWorker(workerName: string): Promise<void> {
        const mf = activeWorkers.get(workerName);
        activeWorkers.delete(workerName);
        lastAccess.delete(workerName);
        await this.#disposeInstance(mf);
    }

    async #disposeInstance(mf: Miniflare | undefined): Promise<void> {
        if (!mf) return;
        disposed.add(mf);
        try {
            await mf.dispose(); // releases the instance's port
        } catch {
            /* best-effort teardown */
        }
    }

    // Lazily started on first deploy; disposes workers idle past the timeout
    // and stops itself once nothing is resident.
    #ensureIdleSweep(): void {
        if (idleSweepTimer) return;
        idleSweepTimer = setInterval(() => {
            const now = Date.now();
            for (const [name, ts] of [...lastAccess]) {
                const mf = activeWorkers.get(name);
                if (mf && inFlight.has(mf)) continue;
                if (now - ts > WORKER_IDLE_TIMEOUT_MS) {
                    void this.#disposeWorker(name);
                }
            }
            if (activeWorkers.size === 0 && idleSweepTimer) {
                clearInterval(idleSweepTimer);
                idleSweepTimer = null;
            }
        }, IDLE_SWEEP_INTERVAL_MS);
        // Don't keep the process (or test runner) alive just for the sweep.
        idleSweepTimer.unref?.();
    }

    override async onServerShutdown(): Promise<void> {
        if (idleSweepTimer) {
            clearInterval(idleSweepTimer);
            idleSweepTimer = null;
        }
        const work = Promise.allSettled([
            ...[...activeWorkers.keys()].map((name) =>
                this.#disposeWorker(name),
            ),
            ...[...draining.values()].map((disposeNow) => disposeNow()),
        ]);
        if (!(await settleWithin(work, FINAL_FLUSH_TIMEOUT_MS))) {
            console.warn('[localworker] final flush timed out');
        }
    }
    async reconstructDeployArgs(workerName: string, row: SubdomainRow) {
        // A null `app_owner` means the worker was never bound to an app: a
        // deleted app takes its rows with it.
        const appOwnerId = row.app_owner as number | null;
        let authorization: string;
        const ownerUser = await this.stores.user.getById(row.user_id);
        if (!ownerUser) throw new Error('Owner seems to not exist');
        const ownerActor = makeActor({ user: ownerUser });

        if (appOwnerId) {
            const app = await this.stores.app.getById(appOwnerId);
            if (!app)
                throw new Error(
                    'Local: Worker belongs to existant application',
                ); // app gone
            authorization = await this.services.auth.createWorkerAppToken(
                ownerActor,
                app.uid,
                workerName,
                { workerUid: row.uuid ? String(row.uuid) : undefined },
            );
        } else {
            const session = await this.services.auth.createWorkerSessionToken(
                ownerActor,
                ownerUser,
                workerName,
                {},
                { workerUid: row.uuid ? String(row.uuid) : undefined },
            );

            authorization = session.token;
        }

        if (row.root_dir_id == null) {
            throw new Error(
                `Local: worker ${workerName} has no root_dir_id (source file)`,
            );
        }
        const sourceEntry = await this.stores.fsEntry.getEntryById(
            row.root_dir_id,
        );
        if (!sourceEntry) {
            throw new Error(
                `Local: worker ${workerName} source file not found (id=${row.root_dir_id})`,
            );
        }
        if (sourceEntry.userId !== ownerUser.id) {
            throw new Error(
                `Local: worker ${workerName} source file is not owned by the worker's owner`,
            );
        }

        const loaded = await loadFileInput(
            {
                fsEntry: this.stores.fsEntry,
                s3Object: this.stores.s3Object,
            },
            this.services.fs,
            ownerActor,
            sourceEntry.path ?? sourceEntry.uuid,
            { maxBytes: MAX_SOURCE_SIZE },
        );
        const sourceCode = loaded.buffer.toString('utf-8');

        const code = getWorkerPreamble() + sourceCode;

        return [workerName, authorization, code];
    }
}
