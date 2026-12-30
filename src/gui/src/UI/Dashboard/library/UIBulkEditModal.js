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

import mountDashboardOverlay from '../dashboardOverlay.js';
import { ICONS } from '../UIDashboardDialog.js';
import { dialogButton, el, setInert, t, uniqueId } from './dom.js';
import { errorText } from './errors.js';
import { createTagInput } from './fieldControls.js';
import { createFieldDraft } from './fieldDraft.js';
import { fieldLabel } from './fields.js';
import { createFieldSuggestions } from './fieldSuggestions.js';
import { setDetailsOnMany } from './libraryClient.js';
import { locationOf } from './searchQuery.js';

/** Items listed one by one, of those that didn't change and of those that may have. */
const MAX_FAILURES_LISTED = 100;

/**
 * Changes details on several files and folders at once: adds and removes tags,
 * sets and clears fields, then says how many changed, and which didn't or may
 * not have.
 *
 * @param {Object} opts
 * @param {{ uid: string, path: string, name: string, isDir: boolean, values?: Object }[]} opts.items - `values`: their details, where known
 * @param {jQuery} [opts.$container]
 * @param {() => void} [opts.onChanged]
 * @returns {{ close: () => void }}
 */
export default function UIBulkEditModal ({ items, $container, onChanged }) {
    /** Changes are on their way: the dialog stays to say what came of them. */
    let writing = false;
    const rows = new Set();
    const suggestions = createFieldSuggestions();
    for ( const { values } of items ) suggestions.learnFrom(values ?? {});

    const tagInput = (label) => {
        const id = uniqueId('library-bulk');
        const error = el('p', { class: 'library-field-error', role: 'alert', id: `${id}-error` });
        const { node, control, value } = createTagInput({
            id,
            suggest: (typed, isWanted) => suggestions.values('tags', typed, isWanted),
            onProblem: (text) => {
                error.textContent = text;
            },
        });
        control.setAttribute('aria-describedby', error.id);
        return { control, value, node: el('div', { class: 'dashboard-form-field' }, [
            el('label', { class: 'dashboard-form-label', for: id, text: t(label) }),
            node,
            error,
        ]) };
    };
    const addTags = tagInput('library_add_tags');
    const removeTags = tagInput('library_remove_tags');

    const list = el('div', { class: 'library-bulk-fields' });
    const addButton = dialogButton(t('library_add_field'), 'quiet', () => addRow());
    const controls = [
        el('div', { class: 'library-bulk-tags' }, [addTags.node, removeTags.node]),
        list,
        el('div', { class: 'library-add-field' }, [addButton]),
    ];
    const status = el('p', { class: 'library-dialog-status', role: 'alert' });
    const progress = el('p', { class: 'dashboard-form-hint', role: 'status' });
    const cancelButton = dialogButton(t('cancel'), 'quiet', () => close());
    const applyButton = dialogButton(t('library_apply'), 'primary', () => apply());

    const { $dialog, close, isClosed } = mountDashboardOverlay({
        html: '<div class="dashboard-dialog dashboard-form-dialog library-dialog library-bulk-dialog" role="dialog" aria-modal="true" tabindex="-1"></div>',
        $container,
        canDismiss: () => ! writing,
    });
    const [dialog] = $dialog;
    const title = el('div', { class: 'dashboard-dialog-title', id: uniqueId('library-dialog-title'), text: t('library_edit_details') });
    const subtitle = items.length === 1 ? items[0].name : t('items_count_other', { count: items.length });
    const body = el('div', { class: 'dashboard-dialog-body library-dialog-body' }, [
        items.some(item => item.isDir) ? el('p', { class: 'dashboard-form-hint', text: t('library_folder_details_hint') }) : null,
        ...controls,
        progress,
        status,
    ]);
    const footer = el('div', { class: 'dashboard-dialog-footer' }, [cancelButton, applyButton]);
    dialog.setAttribute('aria-labelledby', title.id);
    dialog.append(
        el('div', { class: 'dashboard-dialog-header' }, [
            el('div', { class: 'library-dialog-heading' }, [title, el('div', { class: 'library-dialog-subtitle', text: subtitle, title: subtitle })]),
            el('button', { type: 'button', class: 'dashboard-dialog-close', 'aria-label': t('close'), icon: ICONS.close }),
        ]),
        body,
        footer,
    );
    dialog.focus({ preventScroll: true });

    /** One field to set to a value, or to clear. */
    const addRow = () => {
        const action = el('select', { class: 'library-input library-bulk-action', 'aria-label': t('library_change') }, [
            el('option', { value: 'set', text: t('library_set_to') }),
            el('option', { value: 'clear', text: t('library_clear_value') }),
        ]);
        const row = { name: null, action };
        row.draft = createFieldDraft({
            suggestions,
            action,
            refuse: (name) => {
                if ( name === 'tags' ) return t('library_field_tags_above');
                const isTaken = [...rows].some(other => other !== row && other.name === name);
                return isTaken ? t('library_field_listed', { field: fieldLabel(name) }) : null;
            },
        });
        action.addEventListener('change', () => row.draft.toggleValue(action.value === 'set'));
        const node = el('div', { class: 'library-field-form', role: 'group', 'aria-label': t('library_field') }, [
            ...row.draft.nodes,
            el('div', { class: 'library-field-form-actions' }, [dialogButton(t('library_remove'), 'quiet', () => {
                rows.delete(row);
                node.remove();
                addButton.focus();
            })]),
        ]);
        rows.add(row);
        list.append(node);
        row.draft.focus();
        node.scrollIntoView?.({ block: 'nearest' });
    };

    /** @returns {Object|null} What to send, or null when something is missing */
    const readChanges = () => {
        const changes = {};
        for ( const input of [addTags, removeTags] ) {
            if ( input.value() ) continue;
            input.control.focus();
            return null;
        }
        const add = addTags.value();
        const remove = removeTags.value().filter(tag => ! add.includes(tag));
        if ( add.length > 0 || remove.length > 0 ) changes.tags = { add, remove };
        // Each row's name is taken for the ones after it.
        for ( const row of rows ) row.name = null;
        for ( const row of rows ) {
            const clears = row.action.value === 'clear';
            const filled = row.draft.read({ needsValue: ! clears });
            if ( ! filled ) return null;
            row.name = filled.field.name;
            changes[row.name] = clears ? null : filled.value;
        }
        if ( Object.keys(changes).length > 0 ) return changes;
        status.textContent = t('library_nothing_to_change');
        return null;
    };

    /** A result as its name and, where others have the same, its folder. */
    const nameOf = (item) => {
        const isAlone = items.every(other => other === item || other.name !== item.name);
        return el('span', { class: 'library-failure-name' }, [
            item.name,
            isAlone ? null : ' ',
            isAlone ? null : el('span', { class: 'library-failure-folder', text: locationOf(item.path, { home: window.home_path, homeLabel: t('home') }) }),
        ]);
    };

    const showResult = ({ done, failed, unknown }) => {
        const byUid = new Map(items.map(item => [item.uid, item]));
        /** What is said once it is in the page, so that it is read out. */
        const texts = new Map();
        const say = (text, className) => {
            const node = el('p', { class: className, role: 'status' });
            texts.set(node, text);
            return node;
        };
        const listOf = (heading, entries) => (entries.length === 0 ? [] : [
            say(t(heading), 'library-failures-heading'),
            el('ul', { class: 'library-failures' }, entries.slice(0, MAX_FAILURES_LISTED).map(({ uid, error }) => el('li', {}, [
                nameOf(byUid.get(uid)),
                error ? el('span', { class: 'library-failure-reason', text: errorText(error) }) : null,
            ]))),
            entries.length > MAX_FAILURES_LISTED ? el('p', { class: 'dashboard-form-hint', text: t('library_more_failures', { count: entries.length - MAX_FAILURES_LISTED }) }) : null,
        ].filter(Boolean));
        const outcome = done < items.length ? t('library_updated_some', { done, total: items.length })
            : t(done === 1 ? 'library_updated_one' : 'library_updated', { count: done });
        body.replaceChildren(
            // "Updated 0" would say more than is known when some had no answer.
            ...(done === 0 && unknown.length > 0 ? [] : [say(outcome, 'dashboard-dialog-message')]),
            ...listOf('library_not_changed', failed),
            ...listOf('library_maybe_changed', unknown.map(uid => ({ uid }))),
        );
        for ( const [node, text] of texts ) node.textContent = text;
        const doneButton = dialogButton(t('done'), 'primary', () => close());
        footer.replaceChildren(doneButton);
        doneButton.focus();
    };

    /** What is sent is what was there when Apply was pressed. */
    const turnOff = (off) => {
        setInert(controls, off);
        applyButton.disabled = off;
    };

    const apply = async () => {
        status.textContent = '';
        const unknown = [...rows].filter(row => row.draft.isNew());
        if ( unknown.length > 0 ) {
            turnOff(true);
            progress.textContent = t('loading');
            await Promise.all(unknown.map(row => row.draft.waitForName()));
            progress.textContent = '';
            turnOff(false);
            if ( isClosed() ) return;
        }
        const changes = readChanges();
        if ( ! changes ) return;
        writing = true;
        turnOff(true);
        cancelButton.disabled = true;
        progress.textContent = t('library_updating');
        const result = await setDetailsOnMany(items, changes, {
            onProgress: (count) => {
                progress.textContent = t('library_updating_count', { done: count, total: items.length });
            },
        });
        writing = false;
        if ( result.done > 0 || result.unknown.length > 0 ) onChanged?.();
        showResult(result);
    };

    return { close };
}
