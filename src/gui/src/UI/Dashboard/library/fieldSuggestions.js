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
import { keyOfName, nameOfLabel } from './fieldNames.js';
import { countMatches } from './libraryClient.js';

/** Names or values one answer has at most. */
const MOST_FOUND = 50;

/** In place of an answer that nobody wanted any more. */
const NOT_ASKED = { fields: [] };

/** How long a name waits to be told apart from the ones in use. */
const NAME_WAIT_MS = 3000;

/**
 * Finds what starts with some text. Asks once for each, and not at all where
 * everything that starts with less of it was found. Doesn't wait to know that:
 * a slow answer to the first letter shouldn't hold up the word.
 *
 * @template T
 * @param {(start: string, isWanted: () => boolean) => Promise<{ found: T[], isSure: boolean }>} find - Unless it
 *   `isSure`, the same is asked again
 * @returns {(start: string, isWanted?: () => boolean) => Promise<T[]>} Nothing when there is no answer
 */
const createLookup = (find) => {
    /** What was found for sure, by start. */
    const answers = new Map();
    /** Questions on their way, by start, with everyone who wants the answer. */
    const asked = new Map();
    const ask = async (start, { wantedBy }) => {
        let answer = { found: [], isSure: false };
        try {
            answer = await find(start, () => wantedBy.some(isWanted => isWanted()));
        } catch { /* Leaves fewer to suggest */ }
        asked.delete(start);
        if ( answer.isSure ) answers.set(start, answer.found);
        return answer.found;
    };
    return async (start, isWanted = () => true) => {
        for ( let end = 0; end <= start.length; end++ ) {
            const found = answers.get(start.slice(0, end));
            if ( found && (found.length < MOST_FOUND || end === start.length) ) return found;
        }
        let question = asked.get(start);
        if ( question ) {
            question.wantedBy.push(isWanted);
        } else {
            question = { wantedBy: [isWanted] };
            asked.set(start, question);
            question.answer = ask(start, question);
        }
        return await question.answer;
    };
};

/**
 * The fields and values in use, looked up as they are typed. A name typed for a
 * field that is known means that one. The standard fields and the items' own
 * are known at once.
 */
export const createFieldSuggestions = () => {
    /** By name: the standard ones, the items' own, then others as they come. */
    const known = new Map();
    const learn = (fields) => {
        for ( const { name, type } of fields ) {
            if ( ! known.has(name) && ! MEASURED_FIELDS.includes(name) ) known.set(name, { name, type, label: fieldLabel(name) });
        }
    };
    learn(Object.entries(STANDARD_FIELDS).map(([name, type]) => ({ name, type })));

    const lookUpNames = createLookup(async (start, isWanted) => {
        const { fields, indexing } = await countMatches({ fieldPrefix: start }, { isWanted }) ?? NOT_ASKED;
        // `kind` is found too, but is of the file itself.
        learn(fields.filter(({ name }) => name !== 'kind'));
        // None can also mean that looking took too long.
        return { found: fields, isSure: fields.length > 0 && ! indexing };
    });
    /** Learns the names that start as `label` does, and the one it stands for. */
    const findNames = (label, isWanted) => lookUpNames(keyOfName(nameOfLabel(label).name ?? label.trim()), isWanted);

    const lookUpValues = new Map();
    return {
        /** @param {Object} values - An item's own details */
        learnFrom: values => learn(fieldsToShow(values)),
        /** @returns {{ name: string, type: string, label: string }[]} The fields known so far */
        known: () => [...known.values()],
        /**
         * @param {string} typed - All of a name or the start of one
         * @param {() => boolean} [isWanted] - Asked again before the request goes out
         */
        async findNames (typed, isWanted) {
            await findNames(typed, isWanted);
        },
        /** As `findNames`, but goes on without an answer after a while. */
        async waitForName (typed) {
            await Promise.race([findNames(typed), new Promise(resolve => setTimeout(resolve, NAME_WAIT_MS))]);
        },
        /**
         * @param {string} name
         * @param {string} typed
         * @param {() => boolean} [isWanted] - Asked again before the request goes out
         * @returns {Promise<string[]>} Those that start with `typed` and perhaps others, the most common first
         */
        values (name, typed, isWanted) {
            if ( ! lookUpValues.has(name) ) {
                lookUpValues.set(name, createLookup(async (start, isStillWanted) => {
                    const { fields: [field], indexing } = await countMatches({ fields: [name], valuePrefix: start }, { isWanted: isStillWanted }) ?? NOT_ASKED;
                    return { found: (field?.values ?? []).map(({ value }) => value), isSure: field !== undefined && ! indexing };
                }));
            }
            return lookUpValues.get(name)(typed.toLowerCase(), isWanted);
        },
    };
};
