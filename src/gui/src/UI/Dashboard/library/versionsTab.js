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

import mime from '../../../lib/mime.js';
import path from '../../../lib/path.js';
import { paintAvatars } from '../../../helpers/profilePictures.js';
import { intlLocale } from '../../../i18n/intlLocale.js';
import UIDashboardDialog from '../UIDashboardDialog.js';
import { el, t } from './dom.js';
import { errorText } from './errors.js';
import { listVersions } from './libraryClient.js';

/** How long an opened tab has to load its file. */
const KEEP_URL_MS = 60_000;

/**
 * The type to open a file as in a tab, or null for one to download instead.
 * The tab is on this origin, so nothing that can run scripts opens as itself.
 *
 * @param {string} name
 * @returns {string|null}
 */
export const viewableType = (name) => {
    const type = mime.getType(name) ?? '';
    if ( type === 'application/pdf' || /^(audio|video)\//.test(type) ) return type;
    if ( type.startsWith('image/') && type !== 'image/svg+xml' ) return type;
    return type.startsWith('text/') || type === 'application/json' ? 'text/plain;charset=utf-8' : null;
};

/** With the seconds: a file can be saved several times in a minute. */
const formatTime = (seconds) => {
    const date = new Date(seconds * 1000);
    try {
        return date.toLocaleString(intlLocale(window.locale ?? 'en'), { dateStyle: 'medium', timeStyle: 'medium' });
    } catch {
        return date.toLocaleString();
    }
};

/** Tells versions of the same second apart. */
const suffixOf = (nth) => (nth > 1 ? ` (${nth})` : '');

/** `report.pdf` from 2 May 2026 downloads as `report 2026-05-02 140533.pdf`. */
const downloadName = (name, seconds, nth) => {
    const date = new Date(seconds * 1000);
    const two = number => String(number).padStart(2, '0');
    const stamp = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}${suffixOf(nth)}`;
    const extension = path.extname(name);
    return `${name.slice(0, name.length - extension.length)} ${stamp}${extension}`;
};

/**
 * A file's versions in the properties dialog: open, download or restore an
 * earlier one.
 *
 * @param {Object} opts
 * @param {HTMLElement} opts.panel - Where it goes; filled on `show()`
 * @param {{ uid: string, name: string }} opts.file
 * @param {(username: string) => HTMLElement} opts.person - A person's avatar and name
 * @param {jQuery} [opts.$container]
 * @param {(entry: Object) => void} [opts.onRestored]
 * @param {() => void} [opts.onSettings] - Goes to the setting for how many are kept, for the file's owner
 * @param {(message: string) => void} [opts.onLateError] - Told what failed after it was closed
 * @returns {{ show: () => Promise<void>, destroy: () => void }}
 */
export const createVersionsTab = ({ panel, file, person, $container, onRestored, onSettings, onLateError }) => {
    let shown = false;
    let destroyed = false;
    let busy = false;
    let cursor;
    /** How many versions of each second are listed. */
    const listedAt = new Map();
    /** Drops pages of a list that has been loaded again since. */
    let run = 0;

    const status = el('p', { class: 'library-saved', role: 'status' });
    const problem = el('p', { class: 'library-dialog-status', role: 'alert' });
    const storage = el('p', { class: 'library-from-file', text: t('library_versions_storage') });
    const list = el('ul', { class: 'library-versions' });
    const more = el('button', { type: 'button', class: 'library-link-btn', text: t('library_older_versions'), hidden: true, on: { click: () => loadMore() } });

    /** One action at a time, with its outcome said under the list. */
    const act = async (button, message, action) => {
        if ( busy ) return;
        busy = true;
        button.disabled = true;
        problem.textContent = '';
        status.textContent = message;
        try {
            await action();
            status.textContent = '';
        } catch ( err ) {
            status.textContent = '';
            problem.textContent = errorText(err);
            problem.scrollIntoView?.({ block: 'nearest' });
            if ( destroyed ) onLateError?.(`${file.name}: ${problem.textContent}`);
        } finally {
            busy = false;
            button.disabled = false;
            // A disabled button loses the focus.
            if ( button.isConnected && document.activeElement === document.body ) button.focus();
        }
    };

    const read = version => puter.fs.read(file.uid, { version: version.id });

    const saveAs = (blob, version, nth) => {
        const url = URL.createObjectURL(blob);
        const link = el('a', { href: url, download: downloadName(file.name, version.modified, nth) });
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), KEEP_URL_MS);
    };

    const open = async (version, nth) => {
        // Opened now, while it still counts as the click's own.
        const opened = window.open('', '_blank');
        try {
            const blob = await read(version);
            if ( ! opened ) {
                saveAs(blob, version, nth);
                return;
            }
            opened.opener = null;
            const url = URL.createObjectURL(new Blob([blob], { type: viewableType(file.name) }));
            opened.location.replace(url);
            setTimeout(() => URL.revokeObjectURL(url), KEEP_URL_MS);
        } catch ( err ) {
            opened?.close();
            throw err;
        }
    };

    const restore = async (version, name, button) => {
        const confirmed = await UIDashboardDialog({
            message: i18n('library_restore_confirm', { date: name }),
            tone: 'warning',
            buttons: [
                { label: t('cancel'), value: false, type: 'quiet' },
                { label: t('restore'), value: true, type: 'primary' },
            ],
            $container,
            returnFocusTo: button,
        });
        if ( confirmed !== true ) return;
        await act(button, t('library_restoring'), async () => {
            const entry = await puter.fs.restoreVersion({ uid: file.uid, version: version.id });
            onRestored?.(entry);
            if ( ! destroyed ) await load(t('library_restored_no_list'));
        });
        // The button went with the old list.
        if ( ! destroyed && ! button.isConnected ) panel.querySelector('button')?.focus();
    };

    const item = (version) => {
        const nth = (listedAt.get(version.modified) ?? 0) + 1;
        listedAt.set(version.modified, nth);
        const name = formatTime(version.modified) + suffixOf(nth);
        const action = (key, onClick) => el('button', {
            type: 'button',
            class: 'library-link-btn',
            text: t(key),
            'aria-label': `${t(key)}, ${name}`,
            disabled: version.archived,
            on: { click: e => onClick(e.currentTarget) },
        });
        const reading = t('loading');
        return el('li', { class: 'library-version', 'data-version': version.id }, [
            el('div', { class: 'library-version-head' }, [
                el('span', { class: 'library-version-date', text: name }),
                version.isCurrent ? el('span', { class: 'library-version-current', text: t('library_current_version') }) : null,
            ]),
            el('div', { class: 'library-version-meta' }, [
                version.user?.username ? person(version.user.username) : el('span', { text: t('library_unknown_person') }),
                el('span', { text: window.byte_format(version.size) }),
            ]),
            version.archived ? el('p', { class: 'library-from-file', text: t('library_version_archived') }) : null,
            el('div', { class: 'library-version-actions' }, [
                viewableType(file.name) ? action('open', button => act(button, reading, () => open(version, nth))) : null,
                action('download', button => act(button, reading, async () => saveAs(await read(version), version, nth))),
                version.isCurrent ? null : action('restore', button => restore(version, name, button)),
            ]),
        ]);
    };

    const loadPage = async (from) => {
        const current = ++run;
        const page = await listVersions(file.uid, { cursor: from });
        if ( current !== run || destroyed ) return null;
        cursor = page.cursor;
        more.hidden = ! cursor;
        if ( ! from ) listedAt.clear();
        return page.items.map(item);
    };
    const reload = async () => {
        const items = await loadPage();
        if ( ! items ) return;
        list.replaceChildren(...items);
        panel.replaceChildren(...[
            items.length === 0 ? el('div', { class: 'item-props-empty', text: t('library_no_versions') }) : list,
            items.length > 1 || cursor ? storage : null,
            more,
            status,
            problem,
        ].filter(Boolean));
        paintAvatars(panel);
    };
    const loadMore = () => act(more, t('loading'), async () => {
        const items = await loadPage(cursor);
        if ( ! items ) return;
        list.append(...items);
        paintAvatars(panel);
        items[0]?.querySelector('button:not(:disabled)')?.focus();
    });

    /**
     * Lists the versions from the start, or says why it can't.
     *
     * @param {string} [before] - What to say before the reason
     */
    const load = async (before) => {
        try {
            await reload();
        } catch ( err ) {
            // Opening the tab again tries again.
            shown = false;
            if ( destroyed ) return;
            const message = el('div', { class: 'item-props-empty', role: 'alert' });
            panel.replaceChildren(message);
            if ( err?.code !== 'versions_unavailable' ) {
                panel.append(el('button', { type: 'button', class: 'library-link-btn', text: t('retry'), on: { click: retry } }));
            } else if ( onSettings ) {
                panel.append(el('button', { type: 'button', class: 'library-link-btn', text: t('library_version_settings'), on: { click: onSettings } }));
            }
            message.textContent = [before, errorText(err)].filter(Boolean).join(' ');
        }
    };
    const show = async () => {
        if ( shown ) return;
        shown = true;
        panel.replaceChildren(el('div', { class: 'item-props-empty', role: 'status', text: t('loading') }));
        await load();
    };
    const retry = async () => {
        await show();
        if ( ! destroyed ) panel.querySelector('button')?.focus();
    };

    return {
        show,
        destroy () {
            destroyed = true;
        },
    };
};
