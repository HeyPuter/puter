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

// What a link's page needs whether it shows files or takes them.

const config = JSON.parse(document.querySelector('#public-link-config').textContent);
export const main = document.querySelector('#public-link');
// Whoever has the address has access: it goes to the API and nowhere else.
export const api = `${config.apiOrigin}/share/public/${encodeURIComponent(location.pathname.split('/')[2] ?? '')}`;

/** Text for `textContent`, so not encoded. */
export const text = (key, values = []) => window.i18n(key, values, false);

export const element = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
};

export const button = (className, label, onclick) =>
    element('button', { type: 'button', className, textContent: label, onclick });

export function formatSize (bytes) {
    const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'];
    const step = bytes > 0 ? Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1) : 0;
    return new Intl.NumberFormat(undefined, {
        style: 'unit', unit: units[step], unitDisplay: step ? 'short' : 'long', maximumFractionDigits: 1,
    }).format(bytes / 1024 ** step);
}

export const until = expiresAt => text('public_link_until', {
    date: new Date(expiresAt).toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' }),
});

/** What to say of a link that has ended, or never was. */
export const deadLink = heading => [
    element(heading, { textContent: text('public_link_dead_title') }),
    element('p', { textContent: text('public_link_dead_note') }),
];
