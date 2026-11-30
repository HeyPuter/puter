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
 * Cross-provider invariants for the hardcoded model catalogs.
 *
 * Providers resolve a requested model with `models().find((m) => [m.id,
 * ...m.aliases].includes(requested))` and build `list()` by flattening the same
 * ids and aliases. Both go wrong quietly when one identifier is claimed by two
 * entries: `.find()` returns whichever comes first, so the later entry is dead
 * config that no request can ever reach, and `list()` advertises the model
 * twice. Nothing throws, so the only symptom is wrong prices or wrong metadata
 * being served from the entry that happened to win.
 *
 * This is easy to introduce and hard to spot in review — two branches adding
 * the same model independently is enough, which is exactly how
 * `gemini-3.7-flash` ended up in GEMINI_MODELS twice with two different cache
 * prices. These tests are the cheap backstop for that class of mistake, so they
 * live here once rather than being copy-pasted into every provider suite.
 *
 * Two entries claiming one identifier is a genuine defect and the first test
 * below is the guard for it. The other two are hygiene: `modelLookupNames`
 * deduplicates, so a repeated or self-referential alias can no longer change
 * behaviour — it is just noise that reads as if it were load-bearing. Keeping
 * the catalogs free of it is what lets the next reader trust that an alias
 * exists because something needs it.
 *
 * Add new static catalogs to CATALOGS below — the CATALOGS test fails if one is
 * missing, since a catalog nobody registered is a catalog none of this checks.
 * (Its scan keys on filenames containing "model"; see the note on that test.)
 * Each one also needs an entry in VENDOR_TIER_THRESHOLDS.
 */

import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { IChatModel } from './types.js';
import { buildCostsOverride, costKeys } from './utils/pricing.js';
import { ALIBABA_MODELS } from '../../providers/alibaba/chat/models.js';
import { AZURE_MODELS } from '../../providers/azure/chat/models.js';
import { BYTEPLUS_MODELS } from '../../providers/byteplus/chat/models.js';
import { CLAUDE_MODELS } from '../../providers/claude/chat/models.js';
import { DEEPSEEK_MODELS } from '../../providers/deepseek/chat/models.js';
import { GEMINI_MODELS } from '../../providers/gemini/chat/models.js';
import { GROQ_MODELS } from '../../providers/groq/chat/models.js';
import { HOONIFY_MODELS } from '../../providers/hoonify/chat/models.js';
import { META_MODELS } from '../../providers/meta/chat/models.js';
import { MINIMAX_MODELS } from '../../providers/minimax/chat/models.js';
import { MISTRAL_MODELS } from '../../providers/mistral/chat/models.js';
import { MOONSHOT_MODELS } from '../../providers/moonshot/chat/models.js';
import { OPEN_AI_MODELS } from '../../providers/openai/chat/models.js';
import { OPEN_ROUTER_MODEL_OVERRIDES } from '../../providers/openrouter/chat/modelOverrides.js';
import { XAI_CHAT_MODELS } from '../../providers/xai/chat/catalog.js';
import { XAI_MODELS } from '../../providers/xai/chat/models.js';
import { ZAI_MODELS } from '../../providers/zai/chat/models.js';

// Providers whose catalog is fetched at runtime (OpenRouter, Ollama, Together,
// Infron, Neuralwatt) have nothing static to check and are absent by design;
// OpenRouter's hardcoded *overrides* list is still covered.
const CATALOGS: [name: string, models: readonly IChatModel[]][] = [
    ['ALIBABA_MODELS', ALIBABA_MODELS],
    ['AZURE_MODELS', AZURE_MODELS],
    ['BYTEPLUS_MODELS', BYTEPLUS_MODELS],
    ['CLAUDE_MODELS', CLAUDE_MODELS],
    ['DEEPSEEK_MODELS', DEEPSEEK_MODELS],
    ['GEMINI_MODELS', GEMINI_MODELS],
    ['GROQ_MODELS', GROQ_MODELS],
    ['HOONIFY_MODELS', HOONIFY_MODELS],
    ['META_MODELS', META_MODELS],
    ['MINIMAX_MODELS', MINIMAX_MODELS],
    ['MISTRAL_MODELS', MISTRAL_MODELS],
    ['MOONSHOT_MODELS', MOONSHOT_MODELS],
    ['OPEN_AI_MODELS', OPEN_AI_MODELS],
    ['OPEN_ROUTER_MODEL_OVERRIDES', OPEN_ROUTER_MODEL_OVERRIDES],
    ['XAI_MODELS', XAI_MODELS],
    ['ZAI_MODELS', ZAI_MODELS],
];

// A label for the entry an identifier came from, good enough to grep for in a
// failure message even when the duplicated field *is* the id.
const describeEntry = (m: IChatModel, index: number) =>
    `#${index} (${m.name ?? m.id ?? 'unnamed'})`;

describe.each(CATALOGS)('%s', (_name, models) => {
    it('is not empty', () => {
        // Guards the tests below from passing vacuously if an import breaks.
        expect(models.length).toBeGreaterThan(0);
    });

    it('never lets two entries claim the same id, puterId, or alias', () => {
        // Owner of each identifier seen so far, so a collision can name both
        // sides rather than just saying "duplicate found".
        const owners = new Map<string, string>();
        const collisions: string[] = [];

        models.forEach((m, index) => {
            const here = describeEntry(m, index);
            const claimed: [field: string, value: string | undefined][] = [
                ['id', m.id],
                ['puterId', m.puterId],
                ...(m.aliases ?? []).map(
                    (a) => ['alias', a] as [string, string],
                ),
            ];

            // Compare against *other* entries only. An entry repeating a
            // name against itself is caught by the two tests below, which
            // name the exact shape instead of saying "already claimed" —
            // except for an id equal to its own puterId, which no test covers
            // because it registers one key either way and so costs nothing.
            const seenHere = new Set<string>();
            for (const [field, value] of claimed) {
                if (value === undefined) continue;
                if (seenHere.has(value)) continue;
                seenHere.add(value);

                const owner = owners.get(value);
                if (owner !== undefined) {
                    collisions.push(
                        `'${value}' (${field}) is already claimed by entry ${owner}`,
                    );
                } else {
                    owners.set(value, here);
                }
            }
        });

        expect(collisions, collisions.join('\n')).toEqual([]);
    });

    it('never repeats an alias within a single entry', () => {
        // A string listed twice in one aliases array is always a slip: it
        // changes nothing about resolution and just doubles the model in
        // list().
        const repeats: string[] = [];

        models.forEach((m, index) => {
            const seen = new Set<string>();
            for (const alias of m.aliases ?? []) {
                if (seen.has(alias)) {
                    repeats.push(
                        `entry ${describeEntry(m, index)} lists '${alias}' more than once`,
                    );
                }
                seen.add(alias);
            }
        });

        expect(repeats, repeats.join('\n')).toEqual([]);
    });

    it('never re-declares its own id or puterId as an alias', () => {
        // Resolution matches m.id before it ever looks at the aliases, and
        // the driver appends puterId to an entry's lookup names on its own,
        // so either self-alias buys nothing. It reads as though the bare name
        // would stop working without it, which is the actual cost: every
        // later reader has to re-derive that it is inert.
        //
        // flatMap rather than filter().map(): the index has to be the entry's
        // position in the catalog, which a filtered array no longer knows.
        const selfDeclared = models.flatMap((m, index) => {
            const aliases = m.aliases ?? [];
            const fields = [
                ...(aliases.includes(m.id) ? ['id'] : []),
                ...(m.puterId && aliases.includes(m.puterId)
                    ? ['puterId']
                    : []),
            ];
            return fields.map(
                (field) =>
                    `${describeEntry(m, index)} aliases its own ${field}`,
            );
        });

        expect(selfDeclared, selfDeclared.join('\n')).toEqual([]);
    });
});

// -- Registration ----------------------------------------------------

describe('CATALOGS', () => {
    // Everything above is opt-in: a provider added tomorrow gets none of it
    // until someone remembers to list its catalog. That is the same kind of
    // silent gap these tests are about, so the list is checked against what
    // is actually on disk.
    //
    // The scan covers every non-test source file under providers/*/chat/
    // with "model" in its name — models.ts, but also siblings like
    // openrouter's modelOverrides.ts. Importing every provider file
    // regardless of name would drag in SDK modules for a filename sweep, so
    // that naming convention is the one assumption left unenforced here: a
    // catalog in a file named without "model" would escape this net.
    it('lists every static catalog under providers/*/chat/', async () => {
        const providersDir = join(
            dirname(fileURLToPath(import.meta.url)),
            '../../providers',
        );
        const registered = new Map(CATALOGS);
        const found = new Set<string>();
        const problems: string[] = [];

        for (const dir of readdirSync(providersDir, { withFileTypes: true })) {
            if (!dir.isDirectory()) continue;
            const chatDir = join(providersDir, dir.name, 'chat');
            if (!existsSync(chatDir)) continue;

            for (const file of readdirSync(chatDir)) {
                if (!/model/i.test(file)) continue;
                if (!file.endsWith('.ts') || file.endsWith('.test.ts')) {
                    continue;
                }

                const module = await import(
                    pathToFileURL(join(chatDir, file)).href
                );
                for (const [name, value] of Object.entries(module)) {
                    // A catalog is a non-empty array of entries carrying an
                    // id; these files also export default-model ids and
                    // helpers.
                    const isCatalog =
                        Array.isArray(value) &&
                        value.length > 0 &&
                        typeof value[0]?.id === 'string';
                    if (!isCatalog) continue;
                    found.add(name);

                    if (!registered.has(name)) {
                        problems.push(
                            `${dir.name}/chat/${file} exports ${name}`,
                        );
                    } else if (registered.get(name) !== value) {
                        // The row's label names this export but its value is
                        // a different array — the wrong catalog would be the
                        // one getting checked.
                        problems.push(
                            `the CATALOGS row named ${name} does not hold ` +
                                `the ${name} that ${dir.name}/chat/${file} exports`,
                        );
                    }
                }
            }
        }

        expect(problems, problems.join('\n')).toEqual([]);
        // A scan pointed at the wrong directory finds nothing and passes.
        expect([...found].sort()).toEqual([...registered.keys()].sort());
    });
});

describe('provider catalog additions', () => {
    it.each([
        [MISTRAL_MODELS, 'zai-glm-5-3-flash', 15, 50, 3],
        [MISTRAL_MODELS, 'deepseek-v4-1-flash-1017', 30, 120, 0.7],
        [ZAI_MODELS, 'glm-5.3-flashx-legal', 37, 125, 7.5],
        [MINIMAX_MODELS, 'minimax-m3.1-flash', 15, 60, 1.5],
        [BYTEPLUS_MODELS, 'deepseek-v4-1-flash-261017', 30, 120, 0.6],
        [BYTEPLUS_MODELS, 'deepseek-v4-1-flash-economy-261017', 24, 96, 0.5],
    ] as const)(
        'publishes verified prices for %s / %s',
        (models, id, input, output, cached) => {
            const model = models.find((entry) => entry.id === id);
            expect(model?.costs).toMatchObject({
                prompt_tokens: input,
                completion_tokens: output,
                cached_tokens: cached,
            });
            expect(model?.modalities?.input).toContain('image');
        },
    );
});

it.each([
    ['mindlab/macaron-v1.1-venti-pro', 200, 1000, 10],
    ['kimi-k3.1-pro', 200, 1000, 20],
    ['ZHIPU/GLM-5.3', 140, 440, 26],
] as const)(
    'publishes Alibaba International prices for %s',
    (id, input, output, cached) => {
        expect(
            ALIBABA_MODELS.find((model) => model.id === id)?.costs,
        ).toMatchObject({
            prompt_tokens: input,
            completion_tokens: output,
            cached_tokens: cached,
        });
    },
);

// -- Long-prompt pricing tiers ---------------------------------------

// A model whose window passes its vendor's long-prompt threshold must bill long
// prompts at a higher rate. Thresholds come from the vendor's page in `source`.

/** Where a vendor's long-prompt rate starts. */
interface TierBoundary {
    /**
     * The lowest threshold the vendor publishes, so every model that can reach
     * a tier needs a decision.
     */
    threshold: number;
    /** The long rate applies at `threshold` itself, not only above it. */
    inclusive: boolean;
    source: string;
    /** Limits the boundary to one mirrored vendor's models. */
    puterIdPrefix?: string;
    /**
     * Pins the boundary to these model ids, for models the vendor tiers below
     * the vendor's other boundary. It then wins over the boundaries without
     * ids.
     */
    modelIds?: readonly string[];
}

type TierPolicy =
    /** Every model matches exactly one boundary. */
    | { kind: 'tier'; boundaries: readonly TierBoundary[] }
    /** The vendor lists one rate per model whatever the prompt size. */
    | { kind: 'noTier'; source: string }
    /** The entries carry no price; a live feed supplies prices and tiers. */
    | { kind: 'livePricing'; source: string }
    /** The vendor's page could not be read to confirm either way. */
    | { kind: 'unverified'; reason: string };

/** How a model's bills disagree with its vendor's boundary. */
type TierFault =
    | 'no rate'
    | 'long rate under the threshold'
    | 'no higher rate past the threshold'
    | 'short rate at an inclusive threshold'
    | 'long rate at an exclusive threshold'
    | 'short rate at the full window';

/** A part of the bill that carries its own rate. */
type TierSide = 'input' | 'output' | 'thinking' | 'cached';

interface TierProblem {
    side: TierSide;
    fault: TierFault;
}

interface TierExemption {
    reason: string;
    source: string;
    /** The instant the vendor stops billing the tier, when that is scheduled. */
    startsAt?: string;
}

interface KnownTierGap {
    fault: TierFault;
    reason: string;
    source: string;
}

const ANTHROPIC_PRICING =
    'https://platform.claude.com/docs/en/about-claude/pricing#long-context-pricing';
const BYTEPLUS_PRICING = 'https://docs.byteplus.com/en/docs/ModelArk/1544106';
const GEMINI_PRICING = 'https://ai.google.dev/gemini-api/docs/pricing';
const META_PRICING = 'https://dev.meta.ai/docs/pricing-rate-limits';
const MINIMAX_PRICING = 'https://platform.minimax.io/docs/guides/pricing-paygo';
const OPENAI_PRICING = 'https://developers.openai.com/api/docs/pricing';
const XAI_PRICING = 'https://docs.x.ai/docs/models';

const XAI_BOUNDARY = {
    threshold: 200_000,
    inclusive: true,
    source: XAI_PRICING,
};
const XAI_GROK_4_1_FAST_ARCHIVE =
    'https://web.archive.org/web/20251208160216/https://docs.x.ai/docs/models';
// The archived page's longContextThreshold is the field the current page uses
// for a tier that starts at the threshold itself.
const AZURE_GROK_4_1_FAST_BOUNDARY: TierBoundary = {
    threshold: 128_000,
    inclusive: true,
    source: XAI_GROK_4_1_FAST_ARCHIVE,
    modelIds: ['grok-4-1-fast-non-reasoning', 'grok-4-1-fast-reasoning'],
};
const OPENAI_BOUNDARY = {
    threshold: 272_000,
    inclusive: false,
    source: OPENAI_PRICING,
};

// Keyed by CATALOGS row; the first test below fails for a row with no entry.
const VENDOR_TIER_THRESHOLDS: Record<string, TierPolicy> = {
    ALIBABA_MODELS: {
        kind: 'unverified',
        reason:
            'Model Studio tiers some models by input length; not yet checked ' +
            'against https://www.alibabacloud.com/help/en/model-studio/model-pricing',
    },
    // Billed at the mirrored vendor's list price (providers/azure/chat/
    // models.ts).
    AZURE_MODELS: {
        kind: 'tier',
        boundaries: [
            AZURE_GROK_4_1_FAST_BOUNDARY,
            { ...XAI_BOUNDARY, puterIdPrefix: 'azure:x-ai/' },
            { ...OPENAI_BOUNDARY, puterIdPrefix: 'azure:openai/' },
        ],
    },
    BYTEPLUS_MODELS: {
        kind: 'tier',
        boundaries: [
            { threshold: 128_000, inclusive: false, source: BYTEPLUS_PRICING },
        ],
    },
    CLAUDE_MODELS: {
        kind: 'tier',
        boundaries: [
            { threshold: 100_000, inclusive: false, source: ANTHROPIC_PRICING },
        ],
    },
    DEEPSEEK_MODELS: {
        kind: 'noTier',
        source: 'https://api-docs.deepseek.com/quick_start/pricing',
    },
    GEMINI_MODELS: {
        kind: 'tier',
        boundaries: [
            { threshold: 200_000, inclusive: false, source: GEMINI_PRICING },
        ],
    },
    GROQ_MODELS: {
        kind: 'noTier',
        source: 'https://console.groq.com/docs/models',
    },
    HOONIFY_MODELS: {
        kind: 'noTier',
        source: 'https://hoonify.ai/catalog?mode=inference',
    },
    META_MODELS: {
        kind: 'tier',
        boundaries: [
            { threshold: 200_000, inclusive: false, source: META_PRICING },
        ],
    },
    MINIMAX_MODELS: {
        kind: 'tier',
        boundaries: [
            { threshold: 512_000, inclusive: false, source: MINIMAX_PRICING },
        ],
    },
    MISTRAL_MODELS: {
        kind: 'noTier',
        source: 'https://docs.mistral.ai/inference/pricing',
    },
    MOONSHOT_MODELS: {
        kind: 'noTier',
        source: 'https://platform.moonshot.ai/docs/pricing/chat',
    },
    OPEN_AI_MODELS: { kind: 'tier', boundaries: [OPENAI_BOUNDARY] },
    OPEN_ROUTER_MODEL_OVERRIDES: {
        kind: 'livePricing',
        source: 'min_prompt_tokens in the OpenRouter feed, see openrouter/chat/pricing.ts',
    },
    XAI_MODELS: { kind: 'tier', boundaries: [XAI_BOUNDARY] },
    ZAI_MODELS: {
        kind: 'noTier',
        source: 'https://docs.z.ai/guides/overview/pricing',
    },
};

// The direct xAI provider bills a converted copy of XAI_MODELS.
const BILLED_AS: Record<string, readonly IChatModel[]> = {
    XAI_MODELS: XAI_CHAT_MODELS,
};

const OPENAI_FLAT: TierExemption = {
    reason: 'one rate row, no short/long context split',
    source: OPENAI_PRICING,
};
const CLAUDE_FLAT: TierExemption = {
    reason: 'Claude 4.6 and later, except Haiku 5.5, bill the full 1M window at standard pricing',
    source: ANTHROPIC_PRICING,
};
const CLAUDE_4_5_FLAT: TierExemption = {
    reason: 'one price row; only Haiku 5.5 is priced by prompt length',
    source: ANTHROPIC_PRICING,
};
const GEMINI_FLAT: TierExemption = {
    reason: 'one rate, no prompts > 200k row',
    source: GEMINI_PRICING,
};
const BYTEPLUS_FLAT: TierExemption = {
    reason: 'priced by peak/off-peak hours or flat, prompt length "Not applicable"',
    source: BYTEPLUS_PRICING,
};

// Models the vendor bills flat although their window passes the threshold.
const TIER_EXEMPTIONS: Record<string, Record<string, TierExemption>> = {
    AZURE_MODELS: {
        'gpt-5.4-mini': OPENAI_FLAT,
        'gpt-5.4-nano': OPENAI_FLAT,
    },
    BYTEPLUS_MODELS: {
        'dola-seed-2-1-turbo-260628': {
            reason: 'one band, [0, 256] K tokens',
            source: BYTEPLUS_PRICING,
        },
        'deepseek-v4-1-flash-261017': BYTEPLUS_FLAT,
        'deepseek-v4-1-flash-economy-261017': BYTEPLUS_FLAT,
        'deepseek-v4-1-flash-260910': BYTEPLUS_FLAT,
        'deepseek-v4-pro-ga-260813': BYTEPLUS_FLAT,
        'deepseek-v4-flash-ga-260731': BYTEPLUS_FLAT,
        'deepseek-v4-pro-260425': BYTEPLUS_FLAT,
        'deepseek-v4-flash-260425': BYTEPLUS_FLAT,
        'glm-5-3-flash-260828': BYTEPLUS_FLAT,
        'glm-5-2-260617': BYTEPLUS_FLAT,
    },
    CLAUDE_MODELS: {
        'claude-fable-5-2': CLAUDE_FLAT,
        'claude-fable-5-1': CLAUDE_FLAT,
        'claude-fable-5': CLAUDE_FLAT,
        'claude-sonnet-5-5': CLAUDE_FLAT,
        'claude-sonnet-5': CLAUDE_FLAT,
        'claude-opus-5-5': CLAUDE_FLAT,
        'claude-opus-5': CLAUDE_FLAT,
        'claude-opus-4-8': CLAUDE_FLAT,
        'claude-opus-4-7': CLAUDE_FLAT,
        'claude-sonnet-4-6': CLAUDE_FLAT,
        'claude-opus-4-6': CLAUDE_FLAT,
        'claude-opus-4-5-20251101': CLAUDE_4_5_FLAT,
        'claude-haiku-4-5-20251001': CLAUDE_4_5_FLAT,
    },
    GEMINI_MODELS: {
        'gemini-4-argon': GEMINI_FLAT,
        'gemini-4-carbon': GEMINI_FLAT,
        'gemini-4-hydrogen': GEMINI_FLAT,
        'gemini-4-neon': GEMINI_FLAT,
        'gemini-3.8-flash': GEMINI_FLAT,
        'gemini-3.6-flash': GEMINI_FLAT,
        'gemini-3.5-flash-lite': GEMINI_FLAT,
        'gemini-3.1-flash-lite': GEMINI_FLAT,
        'gemini-3-flash-preview': GEMINI_FLAT,
        'gemini-2.5-flash': GEMINI_FLAT,
        'gemini-2.5-flash-lite': GEMINI_FLAT,
        'gemini-2.5-pro': {
            reason: 'the legacy route bills at the one Flash rate from this date',
            source: GEMINI_PRICING,
            startsAt: '2026-12-01T00:00:00.000Z',
        },
        'gemini-3.5-flash': {
            reason: 'served and billed as gemini-3.6-flash, which has one rate',
            source: GEMINI_PRICING,
        },
        'gemini-3.7-flash': {
            reason: 'served and billed as gemini-3.8-flash, which has one rate',
            source: GEMINI_PRICING,
        },
        'gemma-4-31b-it': {
            reason: 'Gemma 4 is free tier only',
            source: GEMINI_PRICING,
        },
        'gemma-4-26b-a4b-it': {
            reason: 'Gemma 4 is free tier only',
            source: GEMINI_PRICING,
        },
    },
    META_MODELS: {
        'muse-spark-1.3': {
            reason: 'no long-context premium on Muse Spark',
            source: META_PRICING,
        },
        'muse-spark-1.2': {
            reason: 'no long-context premium on Muse Spark',
            source: META_PRICING,
        },
        'muse-spark-1.1': {
            reason: 'no long-context premium on Muse Spark',
            source: META_PRICING,
        },
    },
    MINIMAX_MODELS: {
        'minimax-m3.1-flash': {
            reason: 'one rate row; only MiniMax-M3 has the 512k split',
            source: MINIMAX_PRICING,
        },
    },
    OPEN_AI_MODELS: {
        'gpt-5.4-mini': OPENAI_FLAT,
        'gpt-5.4-nano': OPENAI_FLAT,
        'gpt-4.1': OPENAI_FLAT,
        'gpt-4.1-mini': OPENAI_FLAT,
        'chat-latest': OPENAI_FLAT,
    },
};

const BYTEPLUS_SEED_TIER: KnownTierGap = {
    fault: 'no higher rate past the threshold',
    reason: 'BytePlus bills (128, 256] K-token prompts at 2x; catalog has the base band only',
    source: BYTEPLUS_PRICING,
};
const XAI_GROK_4_1_FAST_TIER: KnownTierGap = {
    fault: 'no higher rate past the threshold',
    reason: "xAI's last list price doubled input and output from 128K prompt tokens; catalog is flat",
    source: XAI_GROK_4_1_FAST_ARCHIVE,
};
const AZURE_XAI_BOUNDARY: KnownTierGap = {
    fault: 'short rate at an inclusive threshold',
    reason:
        'xAI and the direct xAI provider bill a prompt of exactly 200,000 ' +
        'tokens at 2x; this Azure mirror bills it at 1x and doubles only ' +
        'above 200,000, which may be deliberate',
    source: XAI_PRICING,
};

// Bills that disagree with the vendor today, each with the one fault it shows.
// Any other fault still fails, and the stale check fails once this one is gone.
const KNOWN_TIER_GAPS: Record<string, Record<string, KnownTierGap>> = {
    AZURE_MODELS: {
        'grok-4-1-fast-non-reasoning': XAI_GROK_4_1_FAST_TIER,
        'grok-4-1-fast-reasoning': XAI_GROK_4_1_FAST_TIER,
        'grok-4.3': AZURE_XAI_BOUNDARY,
        'grok-4-20-non-reasoning': AZURE_XAI_BOUNDARY,
        'grok-4-20-reasoning': AZURE_XAI_BOUNDARY,
    },
    BYTEPLUS_MODELS: {
        'seed-2-0-lite-260428': BYTEPLUS_SEED_TIER,
        'seed-2-0-mini-260428': BYTEPLUS_SEED_TIER,
        'seed-2-0-pro-260328': BYTEPLUS_SEED_TIER,
        'seed-2-0-code-preview-260328': BYTEPLUS_SEED_TIER,
    },
};

// Billing at the moment the suite runs checks a scheduled price change from
// the day it takes effect.
const NOW = new Date();

const exemptionInForce = (exemption: TierExemption | undefined) =>
    exemption !== undefined &&
    (exemption.startsAt === undefined ||
        NOW.getTime() >= Date.parse(exemption.startsAt));

const boundariesFor = (
    model: IChatModel,
    policy: Extract<TierPolicy, { kind: 'tier' }>,
) => {
    const pinned = policy.boundaries.filter((b) =>
        b.modelIds?.includes(model.id),
    );
    if (pinned.length) return pinned;
    return policy.boundaries.filter(
        (b) =>
            b.modelIds === undefined &&
            (b.puterIdPrefix === undefined ||
                model.puterId?.startsWith(b.puterIdPrefix)),
    );
};

const reachesTier = (context: number, boundary: TierBoundary) =>
    boundary.inclusive
        ? context >= boundary.threshold
        : context > boundary.threshold;

/**
 * The sides of a bill that are checked: input and output always, plus thinking
 * and cached reads when the model lists a rate for them.
 */
const tierSides = (model: IChatModel) => {
    const { inputKey, outputKey } = costKeys(model);
    const priced = (key: string) => typeof model.costs?.[key] === 'number';
    const cachedKey = Object.keys(model.costs ?? {}).find((key) =>
        /cache.*read|cached_tokens/.test(key),
    );
    const sides: { side: TierSide; key: string }[] = [
        { side: 'input', key: inputKey },
        { side: 'output', key: outputKey },
    ];
    if (priced('thinking_tokens') && outputKey !== 'thinking_tokens') {
        sides.push({ side: 'thinking', key: 'thinking_tokens' });
    }
    if (cachedKey !== undefined && cachedKey !== inputKey) {
        sides.push({ side: 'cached', key: cachedKey });
    }
    return sides;
};

// Tokens carried on each non-input side of a probe bill.
const CARRIED_TOKENS = 1_000;

const tierFaults = (
    model: IChatModel,
    { threshold, inclusive }: TierBoundary,
): TierProblem[] => {
    const sides = tierSides(model);
    // A cached read counts toward the prompt, so the input side makes room for it.
    const cachedTokens = sides.some((s) => s.side === 'cached')
        ? CARRIED_TOKENS
        : 0;
    const bill = (inputTokens: number, otherTokens: number) => {
        const usage: Record<string, number> = {};
        for (const { side, key } of sides) {
            usage[key] = side === 'input' ? inputTokens : otherTokens;
        }
        const billed = buildCostsOverride(usage, model, NOW);
        return sides.map(({ key }) => billed[key]);
    };
    // One token per side, so each side's rate comes out exactly and a
    // time-of-day rate is the baseline too.
    const rates = bill(1, 1);
    const unpriced = sides.filter((_, i) => !Number.isFinite(rates[i]));
    if (unpriced.length)
        return unpriced.map(({ side }) => ({ side, fault: 'no rate' }));

    const probe = (promptTokens: number) => {
        const inputTokens = promptTokens - cachedTokens;
        const billed = bill(inputTokens, CARRIED_TOKENS);
        return sides.map(({ side }, i) => {
            const shortBill =
                (side === 'input' ? inputTokens : CARRIED_TOKENS) * rates[i];
            return {
                side,
                isShort: billed[i] === shortBill,
                isHigher: billed[i] > shortBill,
            };
        });
    };

    const faults: TierProblem[] = [];
    const flag = (side: TierSide, fault: TierFault) =>
        faults.push({ side, fault });
    for (const { side, isShort } of probe(threshold - 1)) {
        if (!isShort) flag(side, 'long rate under the threshold');
    }
    const atThreshold = probe(threshold);
    const pastThreshold = probe(threshold + 1);
    // The window is the largest prompt a request can send, so a later override
    // that restores the short rate shows only here.
    const atWindow =
        model.context !== undefined && model.context > threshold + 1
            ? probe(model.context)
            : undefined;
    pastThreshold.forEach(({ side, isHigher }, i) => {
        // Without a tier, the boundary and the window show the same gap.
        if (!isHigher) {
            flag(side, 'no higher rate past the threshold');
            return;
        }
        if (inclusive && atThreshold[i].isShort) {
            flag(side, 'short rate at an inclusive threshold');
        }
        if (!inclusive && !atThreshold[i].isShort) {
            flag(side, 'long rate at an exclusive threshold');
        }
        if (atWindow && !atWindow[i].isHigher) {
            flag(side, 'short rate at the full window');
        }
    });
    return faults;
};

/** Whether `fault` shows on every side the model prices. */
const faultOnEverySide = (
    model: IChatModel,
    problems: TierProblem[],
    fault: TierFault,
) =>
    tierSides(model).every(({ side }) =>
        problems.some((p) => p.side === side && p.fault === fault),
    );

const tieredCatalogs = CATALOGS.flatMap(([name, models]) => {
    const policy = VENDOR_TIER_THRESHOLDS[name];
    return policy?.kind === 'tier'
        ? [[name, BILLED_AS[name] ?? models, policy] as const]
        : [];
});

describe('long-prompt pricing tiers', () => {
    it('has a tier policy for exactly the catalogs in CATALOGS', () => {
        expect(Object.keys(VENDOR_TIER_THRESHOLDS).sort()).toEqual(
            CATALOGS.map(([name]) => name).sort(),
        );
        // Guards the per-catalog test from passing vacuously.
        expect(tieredCatalogs.length).toBeGreaterThan(0);
    });

    describe('the checker', () => {
        const boundary: TierBoundary = {
            threshold: 200_000,
            inclusive: true,
            source: 'test',
        };
        const short = { prompt_tokens: 100, completion_tokens: 400 };
        const long = { prompt_tokens: 200, completion_tokens: 600 };
        const model = (costs: Record<string, number>): IChatModel =>
            ({
                id: 'tiered',
                context: 1_000_000,
                input_cost_key: 'prompt_tokens',
                output_cost_key: 'completion_tokens',
                costs: { tokens: 1_000_000, ...costs },
                pricingOverrides: [
                    { minPromptTokens: 200_000, costs: long },
                    { minPromptTokens: 500_000, costs: short },
                ],
            }) as IChatModel;

        it('reports a boundary gap and a full-window gap on the same side', () => {
            expect(tierFaults(model(short), boundary)).toEqual(
                (['input', 'output'] as const).flatMap((side) => [
                    { side, fault: 'short rate at an inclusive threshold' },
                    { side, fault: 'short rate at the full window' },
                ]),
            );
        });

        it('reports a model that lists no output rate', () => {
            expect(
                tierFaults(model({ prompt_tokens: 100 }), boundary),
            ).toEqual([{ side: 'output', fault: 'no rate' }]);
        });
    });

    it.each(tieredCatalogs)(
        '%s bills the long-prompt rate from the vendor threshold',
        (name, models, policy) => {
            const problems: string[] = [];
            const matched = new Set<TierBoundary>();

            for (const m of models) {
                const where = `${name} / ${m.id}`;
                const boundaries = boundariesFor(m, policy);
                if (boundaries.length !== 1) {
                    problems.push(
                        `${where}: matches ${boundaries.length} tier boundaries ` +
                            `in VENDOR_TIER_THRESHOLDS.${name}, needs exactly one`,
                    );
                    continue;
                }
                const [boundary] = boundaries;
                matched.add(boundary);
                if (m.context === undefined) {
                    problems.push(`${where}: no context to check`);
                    continue;
                }
                if (!reachesTier(m.context, boundary)) continue;
                if (exemptionInForce(TIER_EXEMPTIONS[name]?.[m.id])) continue;

                const accepted = KNOWN_TIER_GAPS[name]?.[m.id]?.fault;
                for (const { side, fault } of tierFaults(m, boundary)) {
                    if (fault === accepted) continue;
                    problems.push(
                        `${where}: ${fault} on the ${side} side (context ${m.context}, vendor ` +
                            `threshold ${boundary.threshold}` +
                            `${boundary.inclusive ? ' inclusive' : ''}, ` +
                            `${boundary.source})`,
                    );
                }
            }

            for (const b of policy.boundaries) {
                for (const id of b.modelIds ?? []) {
                    if (!models.some((m) => m.id === id)) {
                        problems.push(
                            `${name}: the ${b.threshold} boundary names ` +
                                `${id}, which is not in the catalog`,
                        );
                    }
                }
                if (!matched.has(b)) {
                    problems.push(
                        `${name}: the ${b.threshold} boundary for ` +
                            `${b.puterIdPrefix ?? 'every model'} matches no model`,
                    );
                }
            }

            expect(
                problems,
                `${problems.join('\n')}\nTo resolve: give the model the ` +
                    "vendor's long-prompt rates. If the vendor bills it one " +
                    `rate, add it to TIER_EXEMPTIONS.${name} with the price ` +
                    'page. If the threshold is wrong, fix ' +
                    `VENDOR_TIER_THRESHOLDS.${name}`,
            ).toEqual([]);
        },
    );

    it('has no stale exemptions or known gaps', () => {
        const catalogs = new Map(
            tieredCatalogs.map(([name, models]) => [name, models]),
        );
        const stale: string[] = [];
        const tables = [
            ['TIER_EXEMPTIONS', TIER_EXEMPTIONS],
            ['KNOWN_TIER_GAPS', KNOWN_TIER_GAPS],
        ] as const;

        for (const [table, byCatalog] of tables) {
            for (const [name, byId] of Object.entries(byCatalog)) {
                const policy = VENDOR_TIER_THRESHOLDS[name];
                for (const id of Object.keys(byId)) {
                    const where = `${table}: ${name} / ${id}`;
                    const model = catalogs.get(name)?.find((m) => m.id === id);
                    if (policy?.kind !== 'tier') {
                        stale.push(`${where}: catalog has no tier threshold`);
                        continue;
                    }
                    if (!model) {
                        stale.push(`${where}: no such model`);
                        continue;
                    }
                    const [boundary] = boundariesFor(model, policy);
                    if (!boundary) {
                        stale.push(`${where}: no tier boundary matches`);
                    } else if (!reachesTier(model.context ?? 0, boundary)) {
                        stale.push(
                            `${where}: context ${model.context} no longer ` +
                                `passes threshold ${boundary.threshold}`,
                        );
                    } else if (table === 'KNOWN_TIER_GAPS') {
                        const { fault } = KNOWN_TIER_GAPS[name][id];
                        if (
                            !faultOnEverySide(
                                model,
                                tierFaults(model, boundary),
                                fault,
                            )
                        ) {
                            stale.push(
                                `${where}: no longer ${fault} on every side`,
                            );
                        }
                    } else if (KNOWN_TIER_GAPS[name]?.[id]) {
                        stale.push(`${where}: also listed as a known gap`);
                    } else if (
                        exemptionInForce(TIER_EXEMPTIONS[name][id]) &&
                        !faultOnEverySide(
                            model,
                            tierFaults(model, boundary),
                            'no higher rate past the threshold',
                        )
                    ) {
                        stale.push(`${where}: model now bills a long rate`);
                    }
                }
            }
        }

        expect(stale, stale.join('\n')).toEqual([]);
    });
});
