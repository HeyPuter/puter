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

import { parent_path_for } from '../../../helpers/sharePaths.js';
import { dialogButton, el, setInert, t, uniqueId } from './dom.js';
import { errorText, isRefusal } from './errors.js';
import { createFieldControl, createTagInput } from './fieldControls.js';
import { createFieldDraft } from './fieldDraft.js';
import { bothChanges, fieldLabel, fieldsToFill, fieldsToShow, fitsType, formatValue, hasChange, isTagEdit, MEASURED_FIELDS, valueIn } from './fields.js';
import { createFieldSuggestions } from './fieldSuggestions.js';
import { changeInTurn, loadPreview, MAX_TURN_MS } from './libraryClient.js';

/**
 * What was entered for a file while any change to it has no answer, by its uid.
 * Kept apart from the dialog, which can be closed and opened again meanwhile.
 */
const filesChanging = new Map();
const changesOf = (uid) => {
    if ( ! filesChanging.has(uid) ) {
        filesChanging.set(uid, { unanswered: 0, sent: 0, lastAnswered: 0, entered: new Map(), savedLast: new Map() });
    }
    return filesChanging.get(uid);
};

/**
 * The details of a file or folder in the properties dialog: its values by
 * field, edited in place and saved as each one is left, new fields, and a
 * preview for a picture.
 *
 * @param {Object} opts
 * @param {HTMLElement} opts.panel - Where it goes; filled on `show()`
 * @param {{ uid: string, path: string, type?: string, isDir?: boolean }} opts.file
 * @param {boolean|Promise<boolean>} opts.canWrite
 * @param {() => void} [opts.onChanged] - After a change was saved
 * @param {(message: string) => void} [opts.onLateError] - A change that failed after the dialog closed
 * @returns {{ show: () => Promise<void>, destroy: () => void }}
 */
export const createDetailsTab = ({ panel, file, canWrite, onChanged, onLateError }) => {
    const abort = new AbortController();
    const isPicture = ! file.isDir && !! file.type?.startsWith('image/');
    const suggestions = createFieldSuggestions({ folder: parent_path_for(file.path) });
    let previewUrl = null;
    let shown = false;
    let writable = false;
    /** What the server said it has: when it was opened, and with each change it took. */
    let details = { values: {}, embedded: [] };
    /** The last change to a field, by name, while nothing says it was made: it was refused, or got no answer. */
    const unsaved = new Map();

    /** The fields on screen by name, with how many changes to each the server hasn't answered. */
    const rows = new Map();
    let savedRow = null;
    const list = el('div', { class: 'item-props-list' });

    /** Says so beside the field, for the last one saved. */
    const saySaved = (row) => {
        savedRow?.setSaved(false);
        savedRow = row;
        savedRow?.setSaved(true);
    };

    /**
     * Shows what is stored in a field, unless changes to it are still on their
     * way.
     *
     * @param {Object} row
     * @param {boolean} wasAnswered - Whether that was about this field
     */
    const showStored = (row, wasAnswered) => {
        if ( row.unanswered > 0 || ! row.editor ) return;
        const { name, type } = row.field;
        const value = valueIn(details.values, name);
        if ( fitsType(type, value) ) {
            row.editor.settle(value, unsaved.has(name));
            return;
        }
        // Somebody else gave it another kind of value.
        const focused = row.node.contains(document.activeElement);
        if ( focused && ! wasAnswered ) return;
        const [field] = fieldsToShow({ [name]: value });
        const next = createRow(field);
        row.node.replaceWith(next.node);
        if ( focused ) next.editor.control.focus();
        next.setError(row.refusal);
        next.editor.settle(value, unsaved.has(name));
    };

    const noteMade = (name) => {
        unsaved.delete(name);
        // What someone set is no longer the photo's own.
        details.embedded = details.embedded.filter(other => other !== name);
        rows.get(name).setFromFile(false);
        rows.get(name).setError('');
    };

    /** The answer to a change has everything the file has now, so it can show that earlier ones were made after all. */
    const takeOver = (name, values) => {
        details.values = values;
        noteMade(name);
        for ( const [other, change] of unsaved ) {
            if ( hasChange(valueIn(values, other), change) ) noteMade(other);
        }
    };

    /** Makes a change that was entered at `enteredAt`, and answers with all the file has. */
    const store = async (changes, enteredAt) => {
        // By uid: another file may be at the path by now.
        const request = { uid: file.uid, changes };
        try {
            return await puter.fs.setMetadata(request);
        } catch ( err ) {
            // Later changes wait that long at most, so from then on one of
            // them may have gone ahead.
            if ( isRefusal(err) || Date.now() - enteredAt >= MAX_TURN_MS ) throw err;
            // It may have been made. Once more does no harm, and what a read
            // finds can be older than this.
            return puter.fs.setMetadata(request);
        }
    };

    const save = async (row, change) => {
        const { name } = row.field;
        const enteredAt = Date.now();
        const all = changesOf(file.uid);
        const nth = ++all.sent;
        all.unanswered++;
        all.entered.set(name, bothChanges(all.entered.get(name), change));
        row.unanswered++;
        row.setBusy(true);
        const send = async () => {
            let answer, error;
            try {
                answer = await store({ [name]: change }, enteredAt);
            } catch ( err ) {
                error = err;
            }
            const isReplaced = ! isTagEdit(change) && all.savedLast.get(name) > nth;
            if ( answer ? nth < all.lastAnswered : isReplaced ) {
                // A later change stopped waiting for this one, which may have
                // undone it: what was entered last goes out again.
                row.unanswered--;
                save(rows.get(name), all.entered.get(name));
                return;
            }
            const refusal = answer ? '' : errorText(error);
            if ( answer ) {
                all.lastAnswered = nth;
                all.savedLast.set(name, nth);
                takeOver(name, answer.values);
            } else {
                unsaved.set(name, change);
                if ( ! isRefusal(error) ) onChanged?.();
            }
            row.unanswered--;
            row.setBusy(row.unanswered > 0);
            if ( refusal ) {
                row.setError(refusal);
                if ( abort.signal.aborted ) onLateError?.(`${fieldLabel(name)}: ${refusal}`);
            } else {
                onChanged?.();
            }
            saySaved(refusal ? null : row);
            // A failure says nothing about the other fields.
            for ( const other of refusal ? [row] : rows.values() ) showStored(other, other === row);
        };
        try {
            await changeInTurn([file.uid], send);
        } catch ( err ) {
            console.error('Failed to show a change to the details:', err);
        } finally {
            if ( --all.unanswered === 0 ) filesChanging.delete(file.uid);
        }
    };

    /** The row of a field, in place of the one it may have had. */
    const createRow = (field, value = valueIn(details.values, field.name)) => {
        const id = uniqueId('library-detail');
        const noteId = `${id}-note`;
        const errorId = `${id}-error`;
        const editable = writable && ! MEASURED_FIELDS.includes(field.name);
        const label = fieldLabel(field.name);
        const note = el('p', { class: 'library-from-file', id: noteId });
        const error = el('p', { class: 'library-field-error', role: 'alert', id: errorId });
        const saved = el('p', { class: 'library-saved', role: 'status' });
        /** Under a field at the edge it would be out of sight. */
        const reveal = (message) => {
            if ( row.node.contains(document.activeElement) ) message.scrollIntoView?.({ block: 'nearest' });
        };
        /** What is in the box now goes before what became of an earlier change. */
        const showError = () => {
            const message = row.problem || row.refusal;
            error.textContent = message;
            if ( message ) reveal(error);
            row.editor?.control.setAttribute('aria-invalid', String(!! message));
        };
        const row = {
            field,
            editor: null,
            /** Why what was typed isn't sent. */
            problem: '',
            /** Why the last change to it wasn't saved. */
            refusal: '',
            unanswered: 0,
            setSaved: (isSaved) => {
                const isShown = isSaved && ! row.problem;
                saved.textContent = isShown ? t('library_saved') : '';
                if ( isShown ) reveal(saved);
            },
            setBusy: busy => row.node.classList.toggle('is-saving', busy),
            setError: (message) => {
                row.refusal = message;
                showError();
            },
            setFromFile: (fromFile) => {
                note.hidden = ! fromFile;
                // Hidden text still describes the control.
                note.textContent = fromFile ? t('library_from_file') : '';
            },
        };
        row.setFromFile(details.embedded.includes(field.name));

        let content;
        if ( ! editable ) {
            content = Array.isArray(value)
                ? el('span', { class: 'library-tag-list' }, value.map(tag => el('span', { class: 'library-tag' }, [el('span', { class: 'library-tag-text', text: tag })])))
                : el('span', { class: 'library-field-text', text: formatValue(value, field.type) });
        } else {
            const suggest = () => suggestions.values(field.name);
            const sayWhy = (problem) => {
                row.problem = problem;
                showError();
                if ( problem ) row.setSaved(false);
            };
            const editor = field.type === 'list'
                ? createTagInput({ id, tags: value, suggest, placeholder: field.name === 'tags' ? t('library_add_tag') : '', onChange: change => save(row, change), onProblem: sayWhy })
                : createFieldControl(field, { id, value, suggest, onCommit: next => save(row, next) });
            editor.control.setAttribute('aria-describedby', `${noteId} ${errorId}`);
            row.editor = editor;
            content = editor.node;
        }
        row.node = el('div', { class: 'item-props-row library-detail-row', 'data-field': field.name }, [
            el(editable ? 'label' : 'div', { class: 'item-props-label', for: editable ? id : undefined, text: label }),
            el('div', { class: 'item-props-value' }, [content, note, error, saved]),
        ]);
        rows.set(field.name, row);
        return row;
    };

    /** "Add field", which a name and a value take the place of while they are filled in. */
    const createAdder = () => {
        const adder = el('div', { class: 'library-add-field' });
        const showButton = ({ focus = false } = {}) => {
            const button = dialogButton(t('library_add_field'), 'quiet', showForm);
            adder.replaceChildren(button);
            if ( focus ) button.focus();
        };
        const showForm = () => {
            const draft = createFieldDraft({
                suggestions,
                refuse: name => (rows.has(name) ? t('library_field_listed', { field: fieldLabel(name) }) : null),
            });
            const close = () => showButton({ focus: true });
            /** What is saved is what was there when Add was pressed. */
            const turnOff = (off) => {
                // Escape goes on closing the form, not the dialog.
                if ( off ) form.focus({ preventScroll: true });
                setInert(draft.nodes, off);
                addButton.disabled = off;
            };
            const add = async () => {
                if ( draft.isNew() ) {
                    turnOff(true);
                    await suggestions.waitForNames();
                    turnOff(false);
                    if ( abort.signal.aborted || ! adder.contains(form) ) return;
                }
                const added = draft.read();
                if ( ! added ) {
                    // The reason makes the form taller.
                    form.scrollIntoView?.({ block: 'nearest' });
                    return;
                }
                const { field, value } = added;
                const row = createRow(field, value);
                list.append(row.node);
                save(row, value);
                close();
            };
            const addButton = dialogButton(t('library_add'), 'primary', add);
            const form = el('div', { class: 'library-field-form', role: 'group', tabindex: '-1', 'aria-label': t('library_add_field') }, [
                ...draft.nodes,
                el('div', { class: 'library-field-form-actions' }, [dialogButton(t('cancel'), 'quiet', close), addButton]),
            ]);
            form.addEventListener('keydown', (e) => {
                if ( e.isComposing || e.keyCode === 229 || e.defaultPrevented ) return;
                if ( e.key === 'Escape' ) {
                    // Closes the form, not the dialog.
                    e.stopPropagation();
                    close();
                } else if ( e.key === 'Enter' && e.target.tagName === 'INPUT' ) {
                    e.preventDefault();
                    add();
                }
            });
            adder.replaceChildren(form);
            draft.focus();
            form.scrollIntoView?.({ block: 'nearest' });
        };
        showButton();
        return adder;
    };

    /** For photos that were in a folder before their details were read. */
    const createPhotoReader = () => {
        const status = el('p', { class: 'dashboard-form-hint', role: 'status', text: t('library_read_photos_hint') });
        const button = dialogButton(t('library_read_photos'), 'quiet', async () => {
            try {
                await puter.fs.scanMetadata({ uid: file.uid });
                status.textContent = t('library_reading_photos');
            } catch ( err ) {
                status.textContent = errorText(err);
            }
        });
        return el('div', { class: 'library-read-photos' }, [button, status]);
    };

    const render = () => {
        const fields = fieldsToShow(details.values, writable ? fieldsToFill(isPicture) : []);
        list.replaceChildren(...fields.map(field => createRow(field).node));
        if ( fields.length === 0 ) list.append(el('div', { class: 'item-props-empty', text: t('library_no_details') }));
        panel.replaceChildren(...[
            file.isDir ? el('p', { class: 'dashboard-form-hint', text: t('library_folder_details_hint') }) : null,
            list,
            writable ? createAdder() : null,
            writable && file.isDir ? createPhotoReader() : null,
        ].filter(Boolean));
    };

    const showPreview = async () => {
        if ( ! isPicture ) return;
        const frame = el('div', { class: 'library-preview' });
        panel.prepend(frame);
        try {
            const blob = await loadPreview(file.uid, abort.signal);
            if ( abort.signal.aborted ) return;
            previewUrl = URL.createObjectURL(blob);
            frame.append(el('img', { src: previewUrl, alt: '' }));
        } catch {
            // No preview of this one; the details are what the tab is for.
            frame.remove();
        }
    };

    return {
        async show () {
            if ( shown ) return;
            shown = true;
            panel.replaceChildren(el('div', { class: 'item-props-empty', role: 'status', text: t('loading') }));
            try {
                [details, writable] = await Promise.all([puter.fs.getMetadata({ uid: file.uid }), canWrite]);
            } catch ( err ) {
                // Opening the tab again tries again.
                shown = false;
                panel.replaceChildren(el('div', { class: 'item-props-empty', role: 'alert', text: errorText(err) }));
                return;
            }
            if ( abort.signal.aborted ) return;
            suggestions.learnFrom(details.values);
            render();
            await showPreview();
        },
        destroy () {
            // Leaving a field saves it, and closing leaves it.
            if ( panel.contains(document.activeElement) ) document.activeElement.blur();
            for ( const { field, problem, refusal, unanswered } of rows.values() ) {
                const why = problem || (unanswered === 0 && refusal);
                if ( why ) onLateError?.(`${fieldLabel(field.name)}: ${why}`);
            }
            abort.abort();
            if ( previewUrl ) URL.revokeObjectURL(previewUrl);
        },
    };
};
