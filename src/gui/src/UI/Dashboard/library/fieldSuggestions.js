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

import { fieldLabel, fieldsToShow, MEASURED_FIELDS, STANDARD_FIELDS } from './fields.js';
import { countMatches, searchInTurn } from './libraryClient.js';

/** Files near an item whose own fields are looked at. */
const FILES_NEARBY = 100;
/** Every file, without anything to match. */
const WHOLE_LIBRARY = { query: '', where: {} };

/** How long a field waits to be told apart from the ones in use. */
const NAMES_WAIT_MS = 3000;

/**
 * The fields and values the library has already. A name typed for one of them
 * means that field, and values are suggested while typing. The standard fields
 * and the items' own are known at once, others once they are asked for.
 *
 * @param {{ folder: string }} opts - Where the items are; files there often have fields few others do
 */
export const createFieldSuggestions = ({ folder }) => {
    /** By name: the standard ones, the items' own, then others as they come. */
    const known = new Map();
    const valuesOf = new Map();
    let loading = null;

    const learn = (fields) => {
        for ( const { name, type } of fields ) {
            if ( ! known.has(name) && ! MEASURED_FIELDS.includes(name) ) known.set(name, { name, type, label: fieldLabel(name) });
        }
    };
    learn(Object.entries(STANDARD_FIELDS).map(([name, type]) => ({ name, type })));

    const listOf = ({ values = [] }) => values.map(({ value }) => value);

    const learnMostUsed = async () => {
        const { fields } = await countMatches(WHOLE_LIBRARY);
        for ( const field of fields ) valuesOf.set(field.name, listOf(field));
        // `kind` is counted too, but is of the file itself.
        learn(fields.filter(({ name }) => name !== 'kind'));
    };
    const learnNearby = async () => {
        const nearby = { query: '', path: folder, limit: FILES_NEARBY, customMetadata: true };
        const { items } = await searchInTurn(() => puter.fs.search(nearby), () => true);
        for ( const item of items ) learn(fieldsToShow(item.customMetadata ?? {}));
    };
    // One that can't be had leaves fewer to suggest.
    const load = () => (loading ??= Promise.allSettled([learnMostUsed(), learnNearby()]));

    const loadValues = async (name) => {
        // Among the most used, its values came with it.
        if ( loading ) await loading;
        if ( valuesOf.has(name) ) return valuesOf.get(name);
        try {
            const answer = await countMatches({ ...WHOLE_LIBRARY, fields: [name] });
            return listOf(answer.fields[0] ?? {});
        } catch {
            return [];
        }
    };

    const asked = new Map();
    return {
        /** @param {Object} values - An item's own details */
        learnFrom: (values) => learn(fieldsToShow(values)),
        /** @returns {{ name: string, type: string, label: string }[]} The fields known so far */
        known: () => [...known.values()],
        /** Asks for the others, once. */
        async load () {
            await load();
        },
        /** As `load`, but goes on without an answer after a while. */
        async waitForNames () {
            await Promise.race([load(), new Promise(resolve => setTimeout(resolve, NAMES_WAIT_MS))]);
        },
        /** @returns {Promise<string[]>} The most common first */
        values (name) {
            if ( ! asked.has(name) ) asked.set(name, loadValues(name));
            return asked.get(name);
        },
    };
};
