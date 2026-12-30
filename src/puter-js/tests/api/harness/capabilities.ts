/**
 * Optional test capabilities, derived from `PUTER_TEST_*` env vars on the
 * node side before the test server boots. Each mapping contributes a
 * capability tag that suite tests can declare via `requires`, plus the
 * config override that makes the backend actually support it. Unset vars
 * mean the dependent tests show up as skipped — a keyless run stays green
 * without silently losing sight of what wasn't covered.
 *
 * Env var names follow the backend AI integration tests
 * (`PUTER_TEST_AI_<PROVIDER>_API_KEY`, see
 * drivers/ai/shared/integrationTestUtil.ts) so one set of secrets drives both
 * test layers.
 *
 * Node-side only: imported by the runners, never bundled into suites.
 * Suites can read the resulting tags from `t.env.capabilities`.
 */

import { fileURLToPath } from 'node:url';

const IN_TREE_EXTENSIONS = fileURLToPath(
    new URL('../../../../../extensions', import.meta.url),
);

type ConfigOverrides = Record<string, unknown>;

type CapabilityMapping = {
    capability: string;
    /** All must be set for the capability to activate. */
    envVars: string[];
    configOverrides: (values: string[]) => ConfigOverrides;
};

const aiProvider = (
    capability: string,
    envVar: string,
    providerId: string,
): CapabilityMapping => ({
    capability,
    envVars: [envVar],
    configOverrides: ([apiKey]) => ({
        providers: { [providerId]: { apiKey } },
    }),
});

const MAPPINGS: CapabilityMapping[] = [
    {
        capability: 'net.wisp',
        envVars: ['PUTER_TEST_WISP_SERVER'],
        configOverrides: ([server]) => ({ wisp: { server } }),
    },
    {
        // Teams registers its own routes, so the suite needs a build that
        // provides them: the var points at a directory supplying the
        // feature. Arrays replace on merge, so the in-tree directory the
        // client env always loads has to be named again alongside it.
        capability: 'teams',
        envVars: ['PUTER_TEST_TEAMS_EXTENSION'],
        configOverrides: ([dir]) => ({
            teams_enabled: true,
            // The shipped default is 1, and the suite creates a team per case
            // against one shared account.
            max_teams_per_user: 100,
            import_ts_extensions: true,
            extensions: [IN_TREE_EXTENSIONS, dir],
        }),
    },
    {
        // The in-process object store keeps no versions, so these need an
        // S3-compatible server and a bucket with versioning switched on.
        capability: 'fs.versions',
        envVars: [
            'PUTER_TEST_VERSIONED_S3_ENDPOINT',
            'PUTER_TEST_VERSIONED_S3_ACCESS_KEY_ID',
            'PUTER_TEST_VERSIONED_S3_SECRET_ACCESS_KEY',
            'PUTER_TEST_VERSIONED_S3_BUCKET',
        ],
        configOverrides: ([endpoint, accessKeyId, secretAccessKey, bucket]) => ({
            s3_bucket: bucket,
            s3_region: 'us-east-1',
            s3: {
                s3Config: {
                    endpoint,
                    accessKeyId,
                    secretAccessKey,
                    region: 'us-east-1',
                    forcePathStyle: true,
                },
            },
        }),
    },
    aiProvider('ai.openai', 'PUTER_TEST_AI_OPENAI_API_KEY', 'openai-completion'),
    aiProvider('ai.claude', 'PUTER_TEST_AI_CLAUDE_API_KEY', 'claude'),
    aiProvider('ai.gemini', 'PUTER_TEST_AI_GEMINI_API_KEY', 'gemini'),
];

const mergeOverrides = (
    base: ConfigOverrides,
    extra: ConfigOverrides,
): ConfigOverrides => {
    const out: ConfigOverrides = { ...base };
    for (const [key, value] of Object.entries(extra)) {
        const existing = out[key];
        if (
            existing &&
            typeof existing === 'object' &&
            !Array.isArray(existing) &&
            value &&
            typeof value === 'object' &&
            !Array.isArray(value)
        ) {
            out[key] = mergeOverrides(
                existing as ConfigOverrides,
                value as ConfigOverrides,
            );
        } else {
            out[key] = value;
        }
    }
    return out;
};

export type PuterJsTestOptions = {
    capabilities: string[];
    configOverrides: ConfigOverrides;
};

/**
 * Resolve capabilities and the matching server config for a suite run.
 * The base config routes worker deploys to the local workerd so the
 * workers suite runs on every platform — that's a dev dependency, not a
 * capability.
 */
export const loadPuterJsTestOptions = (
    env: Record<string, string | undefined> = process.env,
): PuterJsTestOptions => {
    const capabilities: string[] = [];
    let configOverrides: ConfigOverrides = {
        workers: { localServer: 'true' },
        // The seeded accounts are on the free plan, and these suites are about
        // whether the SDK and the wire surfaces behave — not about who is
        // entitled to them. Leaving the plan gate on would turn every
        // subscriber-only route (the OpenAI/Anthropic-compatible ones) into a
        // 402 here. The gate itself is covered against those exact routes in
        // `controllers/puterai/PuterAIController.subscription.http.test.ts`.
        meteringEnforcement: { subscriptions: false },
        // ~500 tests share one account; 'unlimited' means paid-base limits.
        unlimitedMetering: true,
        // `puter.events` is a socket surface, so the suite needs the server
        // half switched on. Off, every subscribe answers `events_disabled` and
        // the suite would only ever cover that one branch. Share handles are
        // on too: `watch` shares and `kv:<handle>` subjects need `kvHandles`,
        // and `read`/`write` shares and handle-addressed KV calls need
        // `kv.shareHandles`. The fold-in routes notifications through events,
        // which `onNotification` reads. User-scope handlers and inline creates
        // are behind `userHandlers`.
        events: {
            enabled: true,
            kvHandles: true,
            notificationsFoldIn: true,
            userHandlers: true,
        },
        kv: { shareHandles: true },
        fileLibrary: {
            metadata: true,
            versions: true,
            publicLinks: true,
            uploadLinks: true,
        },
    };

    for (const mapping of MAPPINGS) {
        const values = mapping.envVars.map((name) => env[name] ?? '');
        if (values.some((v) => v.length === 0)) continue;
        capabilities.push(mapping.capability);
        configOverrides = mergeOverrides(
            configOverrides,
            mapping.configOverrides(values),
        );
    }

    return { capabilities, configOverrides };
};
