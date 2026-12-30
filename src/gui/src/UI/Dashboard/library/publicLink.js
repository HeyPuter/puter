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

import { el, onSettled, t, uniqueId } from './dom.js';
import { formatDay } from './fields.js';

export const DAY_MS = 24 * 60 * 60 * 1000;
/** Links last a year at most; short of it, so the end of the last day still fits. */
const LONGEST_DAYS = 364;

/** What a new link starts with. */
export const DEFAULT_LINK_DAYS = 30;

/** @returns {string} The moment `days` from now, as the API takes it */
export const inDays = (days) => new Date(Date.now() + days * DAY_MS).toISOString();

/** @returns {string} The `YYYY-MM-DD` day of a date here */
export const dayOf = (date) => {
    const two = number => String(number).padStart(2, '0');
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
};

/** @returns {string} The end of a `YYYY-MM-DD` day here, as the API takes it */
export const endOfDay = (day) => {
    const [year, month, date] = day.split('-').map(Number);
    return new Date(year, month - 1, date, 23, 59, 59).toISOString();
};

/** Whether a link's expiry has passed. */
export const linkExpired = (expiresAt) => !! expiresAt && new Date(expiresAt).getTime() <= Date.now();

/**
 * The menu that says when a no-account link stops working.
 *
 * @param {{ onChange: (expiresAt: string|null) => void, onInvalid: () => void }} opts -
 *   `onChange` gets an ISO date, or null for never
 */
export const createExpiryControl = ({ onChange, onInvalid }) => {
    let state = { expiresAt: null, mixed: false };
    const id = uniqueId('library-link-expiry');
    const select = el('select', { id, class: 'library-link-expiry-choice' });
    const input = el('input', { type: 'date', class: 'library-input library-link-expiry-date', 'aria-label': t('library_expires_date'), hidden: true });
    const root = el('div', { class: 'library-link-expiry', hidden: true }, [
        el('label', { for: id, text: t('library_link_expires') }),
        select,
        input,
    ]);

    const render = () => {
        const { expiresAt, mixed } = state;
        const options = [
            ['7', t('library_expires_7')],
            ['30', t('library_expires_30')],
            ['date', t('library_expires_on_date')],
            ['never', t('library_expires_never')],
        ];
        if ( mixed ) options.unshift(['current', t('library_expires_mixed')]);
        else if ( expiresAt ) options.unshift(['current', formatDay(dayOf(new Date(expiresAt)))]);
        select.replaceChildren(...options.map(([value, text]) => el('option', { value, text })));
        select.value = mixed || expiresAt ? 'current' : 'never';
        input.hidden = true;
        input.value = '';
        input.removeAttribute('aria-invalid');
    };

    select.addEventListener('change', () => {
        if ( select.value === 'date' ) {
            input.min = dayOf(new Date());
            input.max = dayOf(new Date(Date.now() + LONGEST_DAYS * DAY_MS));
            input.hidden = false;
            input.focus();
            return;
        }
        input.hidden = true;
        if ( select.value === 'current' ) return;
        onChange(select.value === 'never' ? null : inDays(Number(select.value)));
    });
    onSettled(input, () => {
        if ( input.value === '' ) return;
        const valid = input.value >= input.min && input.value <= input.max;
        input.setAttribute('aria-invalid', String(! valid));
        if ( valid ) onChange(endOfDay(input.value));
        else onInvalid();
    });

    return {
        root,
        select,
        /** @param {{ expiresAt: string|number|null, mixed?: boolean }} next */
        set (next) {
            state = { mixed: false, ...next };
            render();
        },
        setDisabled (disabled) {
            select.disabled = input.disabled = disabled;
        },
    };
};
