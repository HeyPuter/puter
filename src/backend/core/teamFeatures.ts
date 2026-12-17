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

/** One thing a team can turn off for its accounts, and all that belongs to it. */
interface TeamFeatureScope {
    /** What an account is told when its team turned this off. */
    refusal: string;
    /** Driver interfaces: every method of one, or the methods named. */
    drivers?: Readonly<Record<string, 'all' | readonly string[]>>;
    /** `METHOD /path` as registered; a trailing `/*` covers what is under it. */
    routes?: readonly string[];
}

/**
 * The only list of what a team can turn off. The driver dispatcher and the
 * router look calls up here; work that arrives any other way calls
 * `assertTeamFeature` with the feature's name.
 */
export const TEAM_FEATURES = {
    // Also checked by the realtime relay, which is neither.
    ai: {
        refusal: 'Your team has turned off AI.',
        drivers: {
            'puter-chat-completion': 'all',
            'puter-image-generation': 'all',
            'puter-video-generation': 'all',
            'puter-tts': 'all',
            'puter-speech2txt': 'all',
            'puter-speech2speech': 'all',
            'puter-ocr': 'all',
        },
        routes: ['POST /puterai/*'],
    },
    email: {
        refusal: 'Your team has turned off sending email.',
        drivers: {
            'puter-email': 'all',
            'puter-transactional-email': 'all',
        },
        routes: ['POST /email/send'],
    },
    // Sites and workers already up can still be listed and taken down.
    hosting: {
        refusal: 'Your team has turned off publishing websites.',
        drivers: { 'puter-subdomains': ['create', 'update', 'upsert'] },
        routes: [
            'POST /custom-domains',
            'PATCH /custom-domains/:uuid',
            'POST /custom-domains/:uuid/use-www',
        ],
    },
    // Also checked when an edited source file would redeploy its worker.
    workers: {
        refusal: 'Your team has turned off workers.',
        drivers: { workers: ['create'] },
        routes: [
            'POST /events/handlers/publish',
            'POST /events/handlers/publishAll',
        ],
    },
    // Checked where access tokens are made, for the ones the account itself
    // makes: an app's carry only what the app holds, and apps run on them.
    apiTokens: { refusal: 'Your team has turned off API tokens.' },
} as const satisfies Record<string, TeamFeatureScope>;

export type TeamFeature = keyof typeof TEAM_FEATURES;

export const TEAM_FEATURE_NAMES = Object.keys(TEAM_FEATURES) as TeamFeature[];

const SCOPES: [TeamFeature, TeamFeatureScope][] = TEAM_FEATURE_NAMES.map(
    (name) => [name, TEAM_FEATURES[name]],
);

/** The feature a driver call belongs to, or null for one no team turns off. */
export const teamFeatureOfDriver = (
    interfaceName: string,
    method: string,
): TeamFeature | null => {
    for (const [name, { drivers }] of SCOPES) {
        const methods =
            drivers && Object.hasOwn(drivers, interfaceName)
                ? drivers[interfaceName]
                : undefined;
        if (methods === 'all' || methods?.includes(method)) return name;
    }
    return null;
};

/** The feature a registered route belongs to, likewise. */
export const teamFeatureOfRoute = (
    method: string,
    path: string,
): TeamFeature | null => {
    const route = `${method.toUpperCase()} ${path.replace(/(?<=.)\/$/, '')}`;
    for (const [name, { routes }] of SCOPES) {
        const listed = routes?.some((entry) =>
            entry.endsWith('/*')
                ? route.startsWith(entry.slice(0, -1))
                : route === entry,
        );
        if (listed) return name;
    }
    return null;
};
