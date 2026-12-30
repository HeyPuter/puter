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

import { intlLocale } from '../../../i18n/intlLocale.js';
import UIDashboardDialog from '../UIDashboardDialog.js';
import { el, t } from './dom.js';
import { getVersionSettings, libraryEnabled, setVersionsKept } from './libraryClient.js';

/** What can be picked, as far as the plan goes. */
const CHOICES = [1, 2, 5, 10, 25, 50, 100];
/** What turning it on starts with. */
const DEFAULT_KEPT = 2;
const ALL = 'all';

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>';

const formatDate = (seconds) => {
    const date = new Date(seconds * 1000);
    try {
        return date.toLocaleDateString(intlLocale(window.locale ?? 'en'), { dateStyle: 'medium' });
    } catch {
        return date.toLocaleDateString();
    }
};

/**
 * The account setting for how many earlier versions of its files are kept.
 *
 * @param {HTMLElement} card - An empty settings card; stays hidden until the setting is known
 * @param {{ $container?: jQuery }} [options]
 * @returns {{ load: () => Promise<void> }}
 */
export const createVersionHistoryCard = (card, { $container } = {}) => {
    /** `{ keep, maxKeep, keptUntil }` as the server has it, null standing for all. */
    let settings;
    let saving = false;

    const note = el('span', { class: 'version-history-note' });
    const number = el('select', { class: 'version-history-keep', 'aria-label': t('version_history_keep') });
    const toggle = el('input', { type: 'checkbox', class: 'version-history-toggle', 'aria-label': t('version_history') });
    const toggleLabel = el('label', { class: 'dashboard-switch' }, [
        toggle,
        el('span', { class: 'dashboard-switch-slider' }),
    ]);

    const render = () => {
        const { keep, maxKeep, keptUntil } = settings;
        toggle.checked = keep !== 0;
        number.hidden = keep === 0;
        const choices = [...new Set([...CHOICES, ...(keep ? [keep] : [])])]
            .filter(choice => maxKeep === null || choice <= maxKeep)
            .sort((a, b) => a - b);
        number.replaceChildren(
            ...choices.map(choice => el('option', { value: choice, text: t('version_history_keep_count', { count: choice }) })),
            ...(maxKeep === null ? [el('option', { value: ALL, text: t('version_history_keep_all') })] : []),
        );
        if ( keep !== 0 ) number.value = keep ?? ALL;
        note.textContent = [
            maxKeep === null ? null : t('version_history_plan_max', { count: maxKeep }),
            keptUntil ? t('version_history_kept_until', { date: formatDate(keptUntil) }) : null,
        ].filter(Boolean).join(' ');
        note.hidden = ! note.textContent;
    };

    const confirmFewer = (keep, control) => UIDashboardDialog({
        title: t('version_history'),
        message: keep === 0 ? i18n('version_history_off_confirm') : i18n('version_history_fewer_confirm', { count: keep }),
        tone: 'danger',
        buttons: [
            { label: t('cancel'), value: false, type: 'quiet' },
            { label: t('version_history_delete'), value: true, type: 'danger' },
        ],
        $container,
        returnFocusTo: control,
    });

    const save = async (keep, control) => {
        if ( saving ) return;
        saving = true;
        toggleLabel.classList.add('dashboard-switch-pending');
        try {
            // It may have been changed elsewhere.
            settings = await getVersionSettings();
            // Until then, there are more than the setting says.
            const now = settings.keptUntil ? Infinity : settings.keep ?? Infinity;
            if ( (keep ?? Infinity) < now && await confirmFewer(keep, control) !== true ) return;
            settings = await setVersionsKept(keep);
        } catch {
            UIDashboardDialog({
                message: i18n('version_history_save_failed'),
                tone: 'error',
                $container,
                returnFocusTo: control,
            });
            try {
                // It may have been saved all the same.
                settings = await getVersionSettings();
            } catch { /* Shown as it was */ }
        } finally {
            saving = false;
            toggleLabel.classList.remove('dashboard-switch-pending');
            render();
        }
    };

    toggle.addEventListener('click', (e) => {
        if ( saving ) e.preventDefault();
    });
    toggle.addEventListener('change', () => {
        const { maxKeep } = settings;
        save(toggle.checked ? Math.min(DEFAULT_KEPT, maxKeep ?? DEFAULT_KEPT) : 0, toggle);
    });
    number.addEventListener('change', () => save(number.value === ALL ? null : Number(number.value), number));

    card.append(
        el('div', { class: 'dashboard-settings-card-content' }, [
            el('div', { class: 'dashboard-settings-card-icon', icon: ICON }),
            el('div', { class: 'dashboard-settings-card-info' }, [
                el('strong', { text: t('version_history') }),
                el('span', { class: 'version-history-description', text: t('version_history_description') }),
                note,
            ]),
        ]),
        el('div', { class: 'version-history-controls' }, [number, toggleLabel]),
    );

    const load = async () => {
        if ( ! libraryEnabled('versions') || saving ) return;
        try {
            const loaded = await getVersionSettings();
            if ( saving ) return;
            settings = loaded;
            render();
            card.hidden = false;
        } catch {
            // Shown the next time the tab is.
        }
    };

    return { load };
};
