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

import { is_plan_gate_error, open_upgrade_flow } from '../../../helpers/planGate.js';
import { with_verification_gate } from '../../../helpers/verification_gates.js';
import { intlLocale } from '../../../i18n/intlLocale.js';
import { isTouchPrimaryDevice } from '../ContextMenu/ContextMenu.js';
import { el, setInert, t, uniqueId } from './dom.js';
import { errorText } from './errors.js';
import { formatDay } from './fields.js';
import { DAY_MS, dayOf, endOfDay } from './publicLink.js';

const MB = 1024 ** 2;
const GB = 1024 ** 3;
/** How long the copy button says so. */
const COPIED_MS = 2000;

const ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 8 12 3 17 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';

const CHEVRON = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';

/** What refusals say here, by error code. Others say what they say anywhere. */
const ERRORS = {
    folder_is_public: 'library_upload_error_public',
    too_many_upload_links: 'library_upload_error_too_many',
    team_feature_disabled: 'library_upload_error_team',
    cannot_share_item: 'library_upload_error_folder',
    not_enabled: 'library_upload_error_off',
};

const PAUSES = {
    publishedSite: 'library_upload_paused_site',
    publicFolder: 'library_upload_paused_public',
    sharedWithAnyone: 'library_upload_paused_link',
};

const size = (bytes) => window.byte_format(bytes).replace('.00 ', ' ');
const count = (number) => new Intl.NumberFormat(intlLocale(window.locale ?? 'en')).format(number);

/** A link's limits in one line. */
const describeLimits = ({ maxFiles, maxFileSize, maxTotalSize }) => t('library_upload_limits_summary', {
    files: count(maxFiles), size: size(maxFileSize), total: size(maxTotalSize),
});

// -- The form --

/** A labelled control, with room for what is wrong with it. */
const createField = (label, control, { hint = '', beside } = {}) => {
    const id = uniqueId('library-upload');
    const error = el('p', { class: 'library-field-error', id: `${id}-error` });
    control.id = id;
    control.setAttribute('aria-describedby', `${id}-hint ${error.id}`);
    return {
        node: el('div', { class: 'dashboard-form-field' }, [
            el('label', { class: 'dashboard-form-label', for: id, text: t(label) }),
            el('div', { class: 'library-draft-control' }, [control, beside]),
            el('p', { class: 'dashboard-form-hint', id: `${id}-hint`, text: hint }),
            error,
        ]),
        control,
        setProblem: (text) => {
            error.textContent = text;
            control.setAttribute('aria-invalid', String(text !== ''));
        },
    };
};

/**
 * A field for a whole number up to `most`, or for a size with its unit. Reads
 * as the number it was given until someone changes it.
 */
const createNumberField = (label, value, most, { isSize = false } = {}) => {
    const unit = value >= GB ? GB : MB;
    const units = isSize && el('select', { class: 'library-input library-upload-unit', 'aria-label': t('library_upload_unit') }, [
        el('option', { value: MB, text: 'MB' }), el('option', { value: GB, text: 'GB' }),
    ]);
    const input = el('input', {
        type: 'number', class: 'library-input', min: isSize ? 0 : 1, step: isSize ? 'any' : 1,
        inputmode: isSize ? 'decimal' : 'numeric', autocomplete: 'off',
    });
    input.value = isSize ? +(value / unit).toFixed(2) : value;
    if ( units ) units.value = unit;
    const shown = isSize ? size(most) : count(most);
    const field = createField(label, input, { beside: units, hint: t('library_upload_most', { most: shown }) });
    const text = () => `${input.value} ${units?.value}`;
    const given = text();
    return {
        ...field,
        problem: t('library_upload_number_invalid', { most: shown }),
        /** @returns {number|null} Null where it can't be used */
        read () {
            if ( text() === given ) return value;
            const number = isSize ? Math.round(input.value * units.value) : Number(input.value);
            return Number.isInteger(number) && number >= 1 && number <= most ? number : null;
        },
    };
};

const createDateField = (expiresAt, longest) => {
    const given = dayOf(new Date(expiresAt));
    const input = el('input', { type: 'date', class: 'library-input' });
    input.value = given;
    input.min = dayOf(new Date());
    // Short of it, so the end of the last day still fits.
    input.max = dayOf(new Date(Date.now() + longest - DAY_MS));
    const last = formatDay(input.max);
    return {
        ...createField('library_upload_until', input, { hint: t('library_upload_until_hint', { date: last }) }),
        problem: t('library_upload_until_invalid', { date: last }),
        isChanged: () => input.value !== given,
        /** @returns {string|null} Null where it can't be used */
        read () {
            if ( input.value === given ) return endOfDay(given);
            return input.value >= input.min && input.value <= input.max ? endOfDay(input.value) : null;
        },
    };
};

/**
 * Asks for a link's title, end and limits, with the limits folded away.
 *
 * @param {Object} opts
 * @param {Object|null} opts.link - The one to change, or null for a new one
 * @param {(settings: Object) => Promise<void>} opts.onSubmit - Gets what was changed, or all of a new link
 * @param {() => void} opts.onCancel
 */
const createForm = ({ link, onSubmit, onCancel }) => {
    const most = window.gui_params.upload_link_limits;
    const numberField = (name, label, options) =>
        createNumberField(label, link?.[name] ?? most[name].default, most[name].most, options);
    const title = createField(
        'library_upload_title',
        el('input', { type: 'text', class: 'library-input', autocomplete: 'off', maxlength: most.titleLength }),
        { hint: t('library_upload_title_hint') },
    );
    title.control.value = link?.title ?? '';
    const until = createDateField(link?.expiresAt ?? Date.now() + most.lifetimeMs.default, most.lifetimeMs.most);
    const limits = {
        maxFileSize: numberField('maxFileSize', 'library_upload_max_file', { isSize: true }),
        maxFiles: numberField('maxFiles', 'library_upload_max_files'),
        maxTotalSize: numberField('maxTotalSize', 'library_upload_max_total', { isSize: true }),
    };
    const readLimits = () => Object.fromEntries(Object.entries(limits).map(([name, field]) => [name, field.read()]));

    const limitsId = uniqueId('library-upload-limits');
    const limitsNode = el('div', { class: 'library-upload-limits', id: limitsId, hidden: true }, Object.values(limits).map(({ node }) => node));
    const summary = el('span', { class: 'dashboard-form-hint', text: describeLimits(readLimits()) });
    const fold = (folded) => {
        limitsNode.hidden = folded;
        toggle.setAttribute('aria-expanded', String(! folded));
        if ( ! folded ) limitsNode.scrollIntoView?.({ block: 'nearest' });
    };
    const toggle = el('button', {
        type: 'button', class: 'library-upload-limits-toggle', 'aria-expanded': 'false', 'aria-controls': limitsId,
        on: { click: () => fold(! limitsNode.hidden) },
    }, [
        el('span', { class: 'dashboard-form-label', text: t('library_upload_limits') }),
        el('span', { class: 'library-upload-limits-chevron', icon: CHEVRON }),
        summary,
    ]);
    limitsNode.addEventListener('input', () => {
        const values = readLimits();
        if ( ! Object.values(values).includes(null) ) summary.textContent = describeLimits(values);
    });

    /** What was filled in, or null with the reasons on screen. */
    const read = () => {
        const settings = { title: title.control.value.trim() || null, expiresAt: until.read(), ...readLimits() };
        const fields = { expiresAt: until, ...limits };
        const wrong = Object.keys(fields).filter(name => settings[name] === null);
        for ( const [name, field] of Object.entries(fields) ) field.setProblem(wrong.includes(name) ? field.problem : '');
        if ( wrong.length > 0 ) {
            if ( wrong.some(name => name in limits) ) fold(false);
            fields[wrong[0]].control.focus();
            return null;
        }
        if ( ! link ) return settings;
        // What was left alone keeps the exact value it has.
        if ( ! until.isChanged() ) delete settings.expiresAt;
        for ( const name of ['title', ...Object.keys(limits)] ) {
            if ( settings[name] === link[name] ) delete settings[name];
        }
        return settings;
    };

    const submit = el('button', { type: 'submit', class: 'share-modal-btn-quiet library-upload-submit', text: t(link ? 'save' : 'library_upload_create') });
    const parts = [
        title.node, until.node, toggle, limitsNode,
        el('p', { class: 'dashboard-form-hint', text: t('library_upload_who_note', { username: window.user.username }) }),
        el('div', { class: 'library-field-form-actions' }, [
            el('button', { type: 'button', class: 'share-modal-btn-quiet', text: t('cancel'), on: { click: onCancel } }),
            submit,
        ]),
    ];
    const node = el('form', { class: 'library-field-form', novalidate: true, tabindex: '-1', 'aria-label': t(link ? 'library_upload_change' : 'library_upload_new') }, parts);
    node.addEventListener('submit', async (event) => {
        event.preventDefault();
        event.stopPropagation();
        const settings = read();
        if ( ! settings ) return;
        node.focus({ preventScroll: true });
        setInert(parts, true);
        await onSubmit(settings);
        setInert(parts, false);
    });
    // On touch the keyboard would come up over the rest of it.
    return { node, focus: () => (isTouchPrimaryDevice() ? node : title.control).focus() };
};

// -- The section --

/**
 * "Let people add files": the owner's switch for the link through which people
 * without an account add files to a folder, as a row like the one for the link
 * that opens it.
 *
 * @param {Object} opts
 * @param {string} opts.uid - The folder's, which stays what it is when someone renames it
 * @param {string} opts.path - Where it was when the dialog opened
 * @param {(message: string) => void} opts.onDone - What was done, as plain text
 * @param {(message: string) => void} opts.onProblem - Why it wasn't, as plain text
 * @param {() => Promise<void>} opts.onChanged - Lists the folder's shares again, for `setShares`
 * @param {(isOpen: boolean) => void} opts.onForm - Whether its form is open, with what was filled in
 * @returns {{ root: HTMLElement, setShares: (shares: Object[]) => void }}
 */
export const createUploadLinkSection = ({ uid, path, onDone, onProblem, onChanged, onForm }) => {
    const isPublic = path.split('/')[2] === 'Public';
    let link = null;
    /** Whether a link opens the folder, so that people nobody named can see it. */
    let isOpenToAnyone = false;
    /** What takes the place of the link's own actions: its form, or a question. */
    let asking = null;
    let copiedTimer = null;

    const icon = el('span', { class: 'share-modal-general-icon', 'aria-hidden': 'true', icon: ICON });
    const access = el('select', { class: 'library-upload-link-access', 'aria-label': t('library_upload_heading') }, [
        el('option', { value: 'off', text: t('library_upload_off') }),
        el('option', { value: 'on', text: t('share_link_anyone') }),
    ]);
    const note = el('span', { class: 'share-modal-general-note' });
    const body = el('div', { class: 'library-upload-link-body' });
    const root = el('div', { class: 'share-modal-general library-upload-link', role: 'group', 'aria-label': t('library_upload_heading'), hidden: true }, [
        el('h3', { class: 'share-modal-heading', text: t('library_upload_heading') }),
        el('div', { class: 'share-modal-general-row' }, [icon, el('span', { class: 'share-modal-general-text' }, [access, note])]),
        body,
    ]);

    const isFull = () => link !== null && (link.received.files >= link.maxFiles || link.received.bytes >= link.maxTotalSize);
    const noteText = () => {
        if ( link?.pausedBecause ) return t(PAUSES[link.pausedBecause]);
        if ( isFull() ) return t('library_upload_full_note');
        if ( link || asking ) return t('library_upload_on_note');
        if ( isPublic ) return t('library_upload_blocked_public_note');
        return t(isOpenToAnyone ? 'library_upload_blocked_note' : 'library_upload_off_note');
    };

    const button = (text, onClick) => el('button', { type: 'button', class: 'share-modal-btn-quiet', text, on: { click: onClick } });

    /** What the link is set to and has received, and what can be done with it. */
    const createStatus = () => {
        const { title, expiresAt, received, maxFiles, maxTotalSize, url } = link;
        const copy = url && button(t('library_upload_copy'), async () => {
            try {
                await window.copy_to_clipboard(url);
            } catch ( err ) {
                onProblem(errorText(err));
                return;
            }
            clearTimeout(copiedTimer);
            copy.textContent = t('share_link_copied');
            copiedTimer = setTimeout(() => {
                copy.textContent = t('library_upload_copy');
            }, COPIED_MS);
        });
        copy?.setAttribute('aria-live', 'polite');
        return [
            title && el('p', { class: 'library-upload-link-title enable-user-select', dir: 'auto', text: title }),
            el('p', { class: 'dashboard-form-hint', text: received.files === 0 ? t('library_upload_nothing_received') : t('library_upload_received', {
                files: count(received.files), maxFiles: count(maxFiles), size: size(received.bytes), maxSize: size(maxTotalSize),
            }) }),
            el('p', { class: 'dashboard-form-hint', text: t('library_upload_ends', { date: formatDay(dayOf(new Date(expiresAt))) }) }),
            el('div', { class: 'library-upload-link-actions' }, [
                copy,
                button(t('library_upload_change'), openForm),
                button(t('library_upload_new_address'), askForNewAddress),
            ]),
        ].filter(Boolean);
    };

    const render = () => {
        const isOn = link !== null || asking !== null;
        icon.classList.toggle('share-modal-general-icon-open', link !== null && ! link.pausedBecause && ! isFull());
        access.value = isOn ? 'on' : 'off';
        // Refused by the server too, but only once the form is filled in.
        access.disabled = ! isOn && (isPublic || isOpenToAnyone);
        note.textContent = noteText();
        onForm(asking?.localName === 'form');
        if ( asking ) {
            if ( asking.parentNode !== body ) body.replaceChildren(asking);
        } else {
            body.replaceChildren(...(link ? createStatus() : []));
        }
    };

    const stopAsking = () => {
        asking = null;
        render();
        (body.querySelector('button') ?? access).focus({ preventScroll: true });
    };

    /** Escape closes what was opened here, not the dialog. */
    const ask = (node) => {
        node.addEventListener('keydown', (event) => {
            if ( event.key !== 'Escape' || event.isComposing || event.defaultPrevented ) return;
            event.stopPropagation();
            stopAsking();
        });
        asking = node;
        render();
    };

    /**
     * Makes a change and shows what the server has afterwards, whatever came of
     * it. What was asked stays open when it failed.
     *
     * @param {() => Promise<string>} send - Resolves to what was done
     */
    const change = async (send) => {
        access.disabled = true;
        let done = '';
        let problem = '';
        try {
            done = await send();
            asking = null;
        } catch ( err ) {
            // A plan gate gets the flow that clears it, where there is one.
            if ( ! is_plan_gate_error(err) ) problem = Object.hasOwn(ERRORS, err?.code ?? '') ? t(ERRORS[err.code]) : errorText(err);
            else if ( ! open_upgrade_flow() ) problem = t('share_link_requires_plan');
        }
        render();
        if ( done ) onDone(done);
        await onChanged();
        // Last, as a listing that failed has a message of its own.
        if ( problem ) onProblem(problem);
        render();
    };

    /** Makes the link or changes it. Only what `settings` names. */
    const share = async (settings) => {
        const [made] = await with_verification_gate(() => puter.fs.share({
            uid, recipient: { anyone: true, requireAccount: false }, mode: 'upload', ...settings,
        }));
        const wasOn = link !== null;
        link = made;
        // It had ended since it was listed.
        if ( wasOn && made.isNew ) return t('library_upload_replaced');
        if ( settings.rotate ) return t('library_upload_rotated');
        return t(wasOn ? 'library_upload_changed' : 'library_upload_made');
    };

    const focusActions = () => body.querySelector('button')?.focus({ preventScroll: true });

    function openForm () {
        const form = createForm({
            link,
            onCancel: stopAsking,
            onSubmit: async (settings) => {
                if ( link && Object.keys(settings).length === 0 ) {
                    stopAsking();
                    return;
                }
                await change(() => share(settings));
                if ( asking === null ) focusActions();
            },
        });
        ask(form.node);
        form.focus();
        form.node.scrollIntoView?.({ block: 'nearest' });
    }

    function askForNewAddress () {
        const confirm = el('button', { type: 'button', class: 'share-modal-btn-danger', text: t('library_upload_new_address') });
        const buttons = [button(t('cancel'), stopAsking), confirm];
        confirm.addEventListener('click', async () => {
            for ( const one of buttons ) one.disabled = true;
            await change(() => share({ rotate: true }));
            for ( const one of buttons ) one.disabled = false;
            focusActions();
        });
        ask(el('div', { class: 'share-modal-row-confirm library-upload-link-confirm', role: 'group' }, [
            el('span', { class: 'share-modal-confirm-text', text: t('library_upload_rotate_confirm') }),
            el('span', { class: 'share-modal-confirm-actions' }, buttons),
        ]));
        buttons[0].focus({ preventScroll: true });
    }

    access.addEventListener('change', async () => {
        if ( access.value === 'on' ) {
            openForm();
            return;
        }
        if ( ! link ) {
            stopAsking();
            return;
        }
        await change(async () => {
            // Named, or the link that opens the folder would end with it.
            const { failed } = await puter.fs.unshare({ uid, recipient: { anyone: true }, mode: 'upload' });
            // It resolves all the same when the server doesn't find the folder.
            if ( failed.length > 0 ) throw failed[0];
            link = null;
            return t('library_upload_turned_off');
        });
        access.focus({ preventScroll: true });
    });

    return {
        root,
        setShares (shares) {
            const links = shares.filter(share => share.anyone);
            link = links.find(share => share.mode === 'upload') ?? null;
            isOpenToAnyone = links.some(share => share.mode !== 'upload');
            root.hidden = false;
            render();
        },
    };
};
