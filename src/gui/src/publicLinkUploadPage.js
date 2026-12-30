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

import { api, button, deadLink, element, formatSize, main, text, until } from './publicLinkCommon.js';
import { LinkUploads } from './publicLinkUploads.js';

/** How often progress is read out while files are being sent. */
const SPEAK_MS = 30_000;

/** Why a file wasn't sent, and whether trying it again can help. */
const FAILURES = {
    folder: ['public_link_send_folder', false],
    empty: ['public_link_send_empty', false],
    tooLarge: ['public_link_send_too_large', false],
    ended: ['public_link_send_ended', false],
    full: ['public_link_send_full', true],
    busy: ['public_link_send_busy', true],
    connection: ['public_link_send_connection', true],
    unreadable: ['public_link_send_unreadable', true],
    unconfirmed: ['public_link_send_unconfirmed', true],
    failed: ['public_link_send_failed', true],
};

const percent = part => new Intl.NumberFormat(undefined, { style: 'percent' }).format(part);

/** "Files go to **username** on Puter", with the name as text. */
function recipient (username) {
    const [before, after] = text('public_link_send_to', { username: '\n' }).split('\n');
    return element('p', {}, before, element('strong', { textContent: username, dir: 'auto' }), after);
}

/** What was dropped: folders come along as something to refuse by name. */
const droppedFiles = ({ items }) => [...items]
    .filter(({ kind }) => kind === 'file')
    .map(item => ({ file: item.getAsFile(), isFolder: item.webkitGetAsEntry?.()?.isDirectory }))
    .filter(({ file }) => file);

/**
 * The page of a link that takes files, for `{ title, username, maxFileSize, full, expiresAt }`. One that
 * is `full` takes none; once files are being sent, a smaller one may still fit where another didn't.
 */
export function showUploadPage ({ title, username, maxFileSize, full, expiresAt }) {
    const rows = new Map();
    const uploads = new LinkUploads({ api, maxFileSize, onchange: show });

    const picker = element('input', { type: 'file', multiple: true, hidden: true });
    const choose = button('public-link-button public-link-download', text('public_link_send_choose'), () => picker.click());
    const drop = element('div', { className: 'public-link-drop' },
                         choose, picker,
                         element('p', { className: 'public-link-details', textContent: text('public_link_send_drop') }));
    const terms = element('p', {
        className: 'public-link-details',
        textContent: [
            text('public_link_send_limit', { size: formatSize(maxFileSize) }), until(expiresAt),
        ].join(' · '),
    });
    const notice = element('div', { className: 'public-link-notice' });
    notice.setAttribute('role', 'alert');
    const count = element('h2', {});
    const list = element('ul', { className: 'public-link-uploads' });
    list.setAttribute('aria-label', text('public_link_send_list'));
    const sending = element('section', { hidden: true }, count, list);
    /** For screen readers alone: the list itself changes far too often. */
    const spoken = element('p', { className: 'public-link-spoken' });
    spoken.setAttribute('role', 'status');
    let spokenAt = 0;
    let isSummaryDue = false;

    document.title = title || text('public_link_send_title');
    main.classList.add('public-link-send');
    main.replaceChildren(
        element('header', {},
                        element('h1', { textContent: document.title, dir: 'auto' }),
                        recipient(username),
                        terms),
        drop, notice, sending, spoken,
    );

    // -- Choosing files --

    const isClosed = () => full || uploads.ended;
    const add = (files) => {
        if ( isClosed() || ! files.length ) return;
        uploads.add(files);
        speak();
    };
    picker.onchange = () => {
        add([...picker.files].map(file => ({ file })));
        // Or the same file couldn't be chosen twice in a row.
        picker.value = '';
    };
    const hasFiles = event => event.dataTransfer?.types.includes('Files');
    // Anywhere on the page: a file that misses would open in its place.
    addEventListener('dragover', (event) => {
        if ( ! hasFiles(event) ) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = isClosed() ? 'none' : 'copy';
        drop.classList.add('public-link-drop-over');
    });
    addEventListener('dragleave', ({ relatedTarget }) => {
        if ( ! relatedTarget ) drop.classList.remove('public-link-drop-over');
    });
    addEventListener('drop', (event) => {
        if ( ! hasFiles(event) ) return;
        event.preventDefault();
        drop.classList.remove('public-link-drop-over');
        add(droppedFiles(event.dataTransfer));
    });

    // -- Leaving --

    addEventListener('beforeunload', (event) => {
        if ( ! uploads.active ) return;
        event.preventDefault();
        event.returnValue = true;
    });
    addEventListener('pagehide', () => uploads.leave());

    // -- What became of them --

    const inState = (...states) => uploads.items.filter(({ state }) => states.includes(state));
    const counted = () => text('public_link_send_count', {
        sent: inState('sent').length, total: uploads.items.length,
    });

    function speak () {
        spokenAt = Date.now();
        if ( uploads.active ) {
            const items = inState('waiting', 'sending', 'finishing', 'sent');
            const total = items.reduce((sum, { size }) => sum + size, 0);
            const loaded = items.reduce((sum, item) => sum + uploads.loaded(item), 0);
            spoken.textContent = `${counted()} · ${percent(loaded / total)}`;
            return;
        }
        const failed = inState('failed').length;
        spoken.textContent = [
            counted(), ...(failed ? [text('public_link_send_not_sent', { count: failed })] : []),
        ].join(' · ');
    }

    function statusOf (item) {
        const { state, reason, held, size } = item;
        if ( state === 'sending' && ! held ) {
            return text('public_link_send_progress', {
                percent: percent(uploads.loaded(item) / size), size: formatSize(size),
            });
        }
        if ( state !== 'failed' ) return text(`public_link_send_${held ?? state}`);
        return text(FAILURES[reason][0], { size: formatSize(uploads.maxFileSize) });
    }

    function addRow (item) {
        const status = element('p', { className: 'public-link-details' });
        const bar = element('progress', { max: item.size });
        bar.setAttribute('aria-label', item.name);
        const action = button('public-link-button', '');
        const row = element('li', { tabIndex: -1 },
                            element('div', {},
                                             element('p', { className: 'public-link-name', textContent: item.name, title: item.name, dir: 'auto' }),
                                             status),
                            action, bar);
        list.append(row);
        rows.set(item, { row, status, bar, action });
        return rows.get(item);
    }

    function show (item) {
        const { row, status, bar, action, shown } = rows.get(item) ?? addRow(item);
        const { state, reason } = item;
        const said = statusOf(item);
        if ( status.textContent !== said ) status.textContent = said;
        bar.value = uploads.loaded(item);
        if ( Date.now() - spokenAt > SPEAK_MS ) speak();
        if ( shown === state ) return;

        rows.get(item).shown = state;
        row.dataset.state = state;
        bar.hidden = state !== 'sending' && state !== 'finishing';
        const canCancel = state === 'waiting' || state === 'sending';
        const canRetry = state === 'cancelled' || (state === 'failed' && FAILURES[reason][1]);
        // A button that goes would take the focus with it.
        if ( ! canCancel && ! canRetry && document.activeElement === action ) row.focus();
        action.hidden = ! canCancel && ! canRetry;
        action.textContent = text(canRetry ? 'retry' : 'cancel');
        action.setAttribute('aria-label', text(
            canRetry ? 'public_link_send_retry' : 'public_link_send_cancel', { name: item.name },
        ));
        action.onclick = () => canRetry ? uploads.retry(item) : uploads.cancel(item);

        // Once for all that change together.
        if ( isSummaryDue ) return;
        isSummaryDue = true;
        queueMicrotask(summarize);
    }

    function summarize () {
        isSummaryDue = false;
        sending.hidden = false;
        count.textContent = counted();
        showNotice();
        if ( ! uploads.active ) speak();
    }

    /** What holds for the link, and so for every file. */
    function showNotice () {
        const kind = (uploads.ended && 'ended') || ((full || uploads.full) && 'full') || '';
        if ( notice.dataset.kind === kind ) return;
        notice.dataset.kind = kind;
        drop.hidden = terms.hidden = isClosed();
        notice.replaceChildren(...{
            '': [],
            ended: deadLink('h2'),
            full: [
                element('h2', { textContent: text('public_link_send_full') }),
                element('p', { textContent: text('public_link_send_full_note', { username }) }),
            ],
        }[kind]);
    }

    if ( full ) showNotice();
}
