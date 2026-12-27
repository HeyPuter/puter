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
import mountDashboardOverlay from '../dashboardOverlay.js';
import { showHiddenFiles } from '../hiddenFiles.js';
import { ICONS } from '../UIDashboardDialog.js';
import { el, t, uniqueId } from './dom.js';
import { errorText } from './errors.js';
import { createCountsLoader } from './countsLoader.js';
import { createFilterPanel } from './filterPanel.js';
import { countMatches } from './libraryClient.js';
import { createResultsLoader } from './resultsLoader.js';
import { RowMenu } from './rowMenu.js';
import { buildCount, buildSearch, filterChips, hasFilters, isHiddenResult, locationOf, removeFilter, toggleValue } from './searchQuery.js';

const TYPING_PAUSE_MS = 250;
/** Counting reads every match, so it waits for a longer pause. */
const COUNT_PAUSE_MS = 600;
/** Changes are indexed just after they are saved. */
const REFRESH_DELAY_MS = 1500;
/** What new results shouldn't come up under: a dialog, or a menu that acts on the rows there are. */
const IN_FRONT = '.dashboard-dialog-overlay, .item-props-overlay, .context-menu, .context-menu-modal-backdrop';
/** Results loaded again at once when a search is repeated; the rest follow on scrolling. */
const MOST_REPEATED = 1000;
/** Distance from the end, in px, at which the next page loads. */
const LOAD_AHEAD_PX = 800;
/** The refusal for files of someone who doesn't have search. */
const NOT_ENABLED = 'not_enabled';
/** Below this the filters open as a dialog instead of a side panel. */
const SHEET_QUERY = '(max-width: 900px)';

const SEARCH_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>';
const FILTER_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16"/><path d="M7 12h10"/><path d="M10 17h4"/></svg>';

/**
 * Search in the Files tab. Results take the folder's place in the listing and
 * are ordinary rows, so selecting, opening and the menus work on them as
 * usual; the folder's own rows are set aside, and put back when the search is
 * cleared.
 */
export class LibrarySearch {
    /** @param {Object} tab - The Files tab */
    constructor (tab) {
        this.tab = tab;
        this.filesTab = tab.$el_window.find('.files-tab')[0];
        this.files = this.filesTab.querySelector('.files');
        this.rowMenu = new RowMenu();
        this.query = '';
        this.filters = {};
        /** Searches everything instead of the folder on screen. */
        this.everywhere = false;
        /**
         * The search on screen: what was asked, `total` results (null when that isn't known, undefined while they
         * are counted), and whether it is still `uncounted`. Null while the folder is.
         */
        this.applied = null;
        /** The folder the panel's filters are of. */
        this.panelPath = null;
        /** Where the server refused to search: a folder, or null for everything. */
        this.refusedIn = undefined;
        this.typedAt = 0;
        /** The folder's own rows, while results are in their place. */
        this.folder = null;
        /** The results on their way are of the search on screen, so they come up in the same place. */
        this.repeating = false;
        this.panelOpen = false;
        this.loader = createResultsLoader({
            search: params => this.search(params),
            accepts: item => showHiddenFiles() || ! isHiddenResult(item.path),
            onItems: (items, page) => this.showItems(items, page),
            onState: () => this.showState(),
        });
        this.panel = createFilterPanel({
            onChange: (filters) => {
                this.filters = filters;
                this.run();
            },
            onRetry: () => this.count(),
            suggest: (key, typed, isWanted) => this.suggestValues(key, typed, isWanted),
        });
        this.counts = createCountsLoader({
            count: countMatches,
            onTotal: (total) => {
                // The results themselves say it better.
                if ( this.isComplete ) return;
                this.applied.total = total;
                if ( total === 0 ) this.loader.finish();
                this.renderBar();
                this.tab.updateFooterStats();
            },
            onFields: fields => this.panel.land(fields),
            onUncounted: (names, error) => {
                if ( error?.code === NOT_ENABLED ) this.refuse(this.searchedFolder);
                else this.panel.setUncounted(names, error !== null);
            },
        });
        this.mount();
    }

    /** Whether results are on screen. */
    get active () {
        return this.folder !== null;
    }

    get rows () {
        return this.files.querySelectorAll('.row.item');
    }

    /** Whether the rows are still those of the search before. */
    get isStale () {
        return this.files.classList.contains('library-results-stale');
    }

    /** Whether a row was replaced, or is about to be: nothing should open for it any more. */
    isPast (row) {
        return this.isStale || ! row.isConnected;
    }

    /** Whether all results are on screen. */
    get isComplete () {
        const { loading, more, error } = this.loader.state;
        return this.active && ! loading && ! more && ! error;
    }

    mount () {
        const panelId = uniqueId('library-filters');
        this.input = el('input', {
            type: 'search',
            class: 'library-search-input',
            placeholder: t('search'),
            'aria-label': t('library_search_files'),
            autocomplete: 'off',
            autocapitalize: 'off',
            autocorrect: 'off',
            spellcheck: 'false',
            enterkeyhint: 'search',
            on: {
                input: () => {
                    this.query = this.input.value;
                    this.typedAt = Date.now();
                    this.clearButton.hidden = ! this.query;
                    this.runSoon();
                },
                keydown: e => this.onInputKey(e),
            },
        });
        this.clearButton = el('button', {
            type: 'button',
            class: 'library-search-clear',
            'aria-label': t('clear_search'),
            icon: ICONS.close,
            hidden: true,
            on: { click: () => {
                this.close();
                this.input.focus();
            } },
        });
        this.filterCount = el('span', { class: 'library-filter-badge', hidden: true });
        this.filterButton = el('button', {
            type: 'button',
            class: 'path-action-btn library-filter-btn',
            title: t('library_filters'),
            'aria-label': t('library_filters'),
            'aria-expanded': 'false',
            icon: FILTER_ICON,
            on: { click: () => this.togglePanel() },
        }, [this.filterCount]);
        this.filesTab.querySelector('.header .path').append(el('div', { class: 'library-search', role: 'search' }, [
            el('div', { class: 'library-search-field' }, [
                el('span', { class: 'library-search-icon', icon: SEARCH_ICON }),
                this.input,
                this.clearButton,
            ]),
            this.filterButton,
        ]));

        const scopeButton = (everywhere, label) => el('button', {
            type: 'button',
            class: 'library-scope-btn',
            text: t(label),
            on: { click: () => this.setEverywhere(everywhere) },
        });
        this.scopeButtons = [scopeButton(false, 'library_this_folder'), scopeButton(true, 'library_everything')];
        this.scope = el('div', { class: 'library-scope', role: 'group', 'aria-label': t('library_search_in') }, this.scopeButtons);
        this.chips = el('div', { class: 'library-chips', role: 'group', 'aria-label': t('library_filters') });
        this.status = el('div', { class: 'library-status', role: 'status' });
        this.bar = el('div', { class: 'library-bar', hidden: true }, [this.scope, this.chips, this.status]);
        this.filesTab.querySelector('.header .columns').before(this.bar);

        // The side panel; the sheet has a header of its own.
        const onPanelKey = (e) => {
            if ( e.key !== 'Escape' ) return;
            e.stopPropagation();
            this.closePanel({ refocus: true });
        };
        this.panelSlot = el('aside', { class: 'library-filters', id: panelId, 'aria-label': t('library_filters'), hidden: true, on: { keydown: onPanelKey } }, [
            el('div', { class: 'library-filters-header' }, [
                el('h3', { text: t('library_filters') }),
                el('button', {
                    type: 'button',
                    class: 'dashboard-dialog-close',
                    'aria-label': t('close'),
                    icon: ICONS.close,
                    on: { click: () => this.closePanel({ refocus: true }) },
                }),
            ]),
        ]);
        this.filterButton.setAttribute('aria-controls', panelId);
        this.filesTab.append(this.panelSlot);
        // A panel opened for one layout doesn't fit the other.
        window.matchMedia?.(SHEET_QUERY).addEventListener?.('change', () => this.closePanel());
        // The breadcrumbs have little room beside the search box, less with the
        // panel open, and the web font makes them wider once it is in.
        document.fonts?.addEventListener?.('loadingdone', () => this.tab.revealCurrentCrumb());

        this.tail = el('div', { class: 'library-results-tail', role: 'status' });
        this.notice = el('div', { class: 'files-notice library-notice', role: 'status' });
        this.files.addEventListener('scroll', () => this.loadIfNearEnd(), { passive: true });
        const crumbs = this.filesTab.querySelector('.path-breadcrumbs');
        if ( window.ResizeObserver ) new ResizeObserver(() => this.tab.revealCurrentCrumb()).observe(crumbs);
        // Says that there is more of the path to the left, where it is cut off.
        crumbs.addEventListener('scroll', () => crumbs.classList.toggle('library-crumbs-cut', crumbs.scrollLeft > 0), { passive: true });
        this.renderBar();
    }

    onInputKey (e) {
        if ( e.isComposing || e.keyCode === 229 ) return;
        if ( e.key === 'Escape' ) {
            // The listing would take it as "deselect".
            e.stopPropagation();
            e.preventDefault();
            if ( this.query || this.active ) this.close();
            else this.tab.focusListing();
        } else if ( e.key === 'Enter' ) {
            e.preventDefault();
            this.run();
        } else if ( e.key === 'ArrowDown' && this.active ) {
            const first = this.files.querySelector('.row.item');
            if ( ! first ) return;
            e.preventDefault();
            e.stopPropagation();
            this.tab.focusListing();
            this.tab.selectRowsWhere(row => row === first);
        }
    }

    // ---------------------------------------------------------------- scope

    /**
     * The folder "This folder" stands for, or null where only everything can
     * be searched: Home and `/` are everything, Shared isn't a folder, and
     * the Trash isn't indexed.
     */
    get searchableFolder () {
        const folder = this.tab.currentPath;
        if ( ! folder || ['/', window.home_path, window.shared_path, window.trash_path].includes(folder) ) return null;
        return folder.startsWith(`${window.trash_path}/`) ? null : folder;
    }

    get searchedFolder () {
        return this.everywhere ? null : this.searchableFolder;
    }

    setEverywhere (everywhere) {
        if ( this.everywhere === everywhere ) return;
        this.everywhere = everywhere;
        this.renderBar();
        this.run();
    }

    /** Whether search is known not to be there for what would be searched. */
    get refused () {
        return this.refusedIn === this.searchedFolder;
    }

    refuse (where) {
        this.refusedIn = where;
        if ( ! this.refused ) return;
        this.counts.stop();
        this.closePanel({ refocus: this.panel.root.contains(document.activeElement) });
        this.renderBar();
    }

    get question () {
        return {
            query: this.query,
            folder: this.searchedFolder,
            filters: this.filters,
            typeOf: this.panel.typeOf,
        };
    }

    /** What the filters' values are of: the search on screen, or else all that would be searched. */
    get countedSearch () {
        return this.applied ?? { ...this.question, query: '', filters: {} };
    }

    // --------------------------------------------------------------- running

    runSoon () {
        clearTimeout(this.timer);
        clearTimeout(this.countTimer);
        this.timer = setTimeout(() => this.run(), TYPING_PAUSE_MS);
    }

    async search (params) {
        if ( this.refused ) throw { code: NOT_ENABLED };
        try {
            // Editing several results goes by the fields they have.
            return await puter.fs.search({ ...params, customMetadata: true });
        } catch ( err ) {
            if ( err?.code === NOT_ENABLED ) this.refuse(params.path ?? null);
            throw err;
        }
    }

    /**
     * Searches for what the box and filters say, or goes back to the folder
     * when they say nothing.
     *
     * @param {{ repeat?: boolean, recount?: boolean }} [options] - `repeat`
     *   keeps the place and the selection if the search on screen is the same,
     *   and without `recount` its counts as well
     */
    async run ({ repeat = false, recount = true } = {}) {
        clearTimeout(this.timer);
        this.panel.setFilters(this.filters);
        this.renderBar();
        // A listing still on its way would land on top of the results, and a
        // dialog open for the selection needs that to stay.
        if ( this.tab.renderingDirectory || document.querySelector('.library-bulk-dialog') ) {
            this.runSoon();
            return;
        }
        const { question } = this;
        const params = buildSearch({
            ...question,
            sortBy: this.tab.activeSortColumn(),
            sortOrder: this.tab.sortDirection,
        });
        const key = JSON.stringify({ ...params, sortBy: undefined, sortOrder: undefined });
        const isSame = this.applied?.key === key;
        if ( ! isSame ) this.dropSelection();
        if ( ! isSame || recount ) {
            clearTimeout(this.refreshTimer);
            this.counts.stop();
            if ( this.panelOpen ) this.panel.setLoading();
        }
        if ( ! params ) {
            this.leave();
            this.renderBar();
            this.countSoon();
            return;
        }
        if ( ! isSame ) this.applied = { ...question, key, total: undefined, uncounted: true };
        else if ( recount ) this.applied.uncounted = true;
        this.enter();
        this.repeating = repeat && isSame && ! this.isStale;
        this.files.classList.toggle('library-results-stale', ! this.repeating);
        await this.loader.start(params, { atLeast: this.repeating ? Math.min(this.rows.length, MOST_REPEATED) : 1 });
    }

    /** For another search, whose results take the rows' place. */
    dropSelection () {
        this.rowMenu.close();
        if ( ! this.active ) return;
        $(this.rows).removeClass('selected');
        this.tab.updateFooterStats();
    }

    /** Searches again after a change made here, once that is indexed and nothing is in front. */
    refreshSoon () {
        clearTimeout(this.refreshTimer);
        this.refreshTimer = setTimeout(() => {
            if ( document.querySelector(IN_FRONT) || $(this.files).find('.item-name-editor-active:visible').length > 0 ) this.refreshSoon();
            else this.run({ repeat: true });
        }, REFRESH_DELAY_MS);
    }

    /** Counts once typing has settled. */
    countSoon () {
        clearTimeout(this.countTimer);
        const wait = this.typedAt + COUNT_PAUSE_MS - Date.now();
        if ( wait <= 0 ) this.count();
        else this.countTimer = setTimeout(() => this.count(), wait);
    }

    /**
     * Counts what the search found, and the filters' values while they show.
     *
     * @param {{ total?: boolean }} [options] - Whether to count the results themselves
     */
    count ({ total = true } = {}) {
        clearTimeout(this.countTimer);
        const { applied } = this;
        if ( applied ) applied.uncounted = false;
        if ( this.refused || (! applied && ! this.panelOpen) ) {
            this.counts.stop();
            return;
        }
        const asked = this.countedSearch;
        this.panel.expect(JSON.stringify([asked.query.trim(), asked.folder]));
        if ( applied?.total === null ) applied.total = undefined;
        if ( this.panelOpen ) this.panel.setLoading();
        this.renderBar();
        this.counts.start(buildCount(asked), {
            total: applied !== null && ! this.isComplete && total,
            fields: this.panelOpen ? this.panel.needed() : null,
        });
    }

    /** The values of a field that start with what was typed in its filter. */
    async suggestValues (key, typed, isWanted) {
        try {
            const answer = await countMatches({ ...buildCount(this.countedSearch), fields: [key], valuePrefix: typed }, { isWanted });
            return (answer?.fields[0]?.values ?? []).map(({ value }) => value);
        } catch {
            // It can still be typed in full.
            return [];
        }
    }

    // --------------------------------------------------------------- results

    enter () {
        if ( this.active ) return;
        this.watchForChanges();
        this.tab.closeImagePreview?.();
        this.folder = {
            path: this.tab.currentPath,
            nodes: [...this.files.childNodes],
            scrollTop: this.files.scrollTop,
            anchor: window.latest_selected_item,
            // Something happened to it while it was away.
            changed: false,
        };
        this.files.replaceChildren();
        window.latest_selected_item = null;
        window.active_element = null;
        this.setChrome(true);
        this.tab.showSpinner();
    }

    /**
     * Takes the results away.
     *
     * @param {{ restore?: boolean }} [options] - `restore` puts the folder
     *   back as it was
     */
    leave ({ restore = true } = {}) {
        this.loader.stop();
        this.applied = null;
        this.counts.stop();
        if ( ! this.active ) return;
        const { folder, tab } = this;
        this.folder = null;
        tab.closeImagePreview?.();
        tab.missingThumbnails?.reset();
        tab.hideSpinner();
        // jQuery's, so the rows' own handlers and data go with them.
        $(this.files).empty();
        this.files.classList.remove('library-results-stale');
        this.files.removeAttribute('aria-busy');
        this.setChrome(false);
        if ( ! restore ) return;

        this.files.append(...folder.nodes);
        this.files.scrollTop = folder.scrollTop;
        if ( folder.anchor?.isConnected ) window.latest_selected_item = folder.anchor;
        for ( const row of this.files.querySelectorAll('.row.item') ) {
            const fsentry = $(row).data('fsentry');
            if ( fsentry ) tab.fillMissingThumbnail(row, fsentry);
        }
        tab.applyColumnWidths();
        tab.updateFooterStats();
        if ( folder.changed || window.socket?.connected === false ) {
            tab.refreshKeepingSelection({ skipNavHistory: true, skipUrlUpdate: true });
        }
    }

    /** Clears the box and the filters, and goes back to the folder. */
    close ({ restore = true } = {}) {
        clearTimeout(this.timer);
        this.query = '';
        this.input.value = '';
        this.clearButton.hidden = true;
        this.filters = {};
        this.everywhere = false;
        this.panel.setFilters(this.filters);
        this.leave({ restore });
        this.renderBar();
        if ( restore ) this.count();
    }

    /** The listing's header while results show: a Location column, no New or Upload. */
    setChrome (searching) {
        this.filesTab.classList.toggle('library-searching', searching);
        this.filesTab.querySelector('.header .columns .item-shared-by .sortable-label').textContent =
            t(searching ? 'library_location' : 'shared_by');
        this.tab.syncSharedViewChrome();
        this.tab.updateSortIndicators();
    }

    async showItems (items, { first, isCurrent }) {
        const icons = await Promise.allSettled(items.map(item => this.tab.rowIcon(item)));
        if ( ! isCurrent() ) return;
        const restorePlace = first && this.repeating ? this.tab.rememberPlace() : null;
        if ( first ) {
            this.clearRows();
            this.files.scrollTop = 0;
        }
        const rows = this.appendRows(items, icons);
        if ( first ) this.tab.applyColumnWidths();
        else if ( rows.length > 0 ) this.tab.applyColumnWidthsToRow($(rows));
        restorePlace?.();
        this.tab.renderEmptyPlaceholderIfNeeded();
        this.tab.updateFooterStats();
        this.tab.updateOpenFileDots();
    }

    clearRows () {
        this.rowMenu.close();
        this.tab.missingThumbnails?.reset();
        this.tab.hideSpinner();
        const focused = [this.notice, this.tail].some(node => node.contains(document.activeElement));
        $(this.files).empty();
        this.showEnd(this.tail, null);
        if ( focused ) this.tab.focusListing();
        this.files.classList.remove('library-results-stale');
        window.latest_selected_item = null;
        window.active_element = null;
    }

    /** Adds rows to the end. */
    appendRows (items, icons) {
        const before = this.rows.length;
        items.forEach((item, i) => {
            const icon = icons[i].status === 'fulfilled' ? icons[i].value : { image: window.icons['file.svg'], type: 'icon' };
            // With its icon known this adds the row before it returns.
            this.tab.renderItem(item, icon);
        });
        const rows = [...this.rows].slice(before);
        for ( const row of rows ) this.addLocation(row);
        this.files.append(this.tail);
        return rows;
    }

    addLocation (row) {
        const label = locationOf(row.getAttribute('data-path'), {
            folder: this.applied.folder,
            home: window.home_path,
            homeLabel: t('home'),
        });
        row.querySelector('.item-metadata')?.prepend(
            el('div', { class: 'item-shared-by item-location', title: label }, [
                el('span', { class: 'item-shared-by-name', text: label.slice(label.lastIndexOf('/') + 1) }),
            ]),
            el('div', { class: 'col-spacer' }),
        );
    }

    loadIfNearEnd () {
        const { more, paused, error } = this.loader.state;
        if ( ! this.active || ! more || paused || error ) return;
        const { scrollTop, scrollHeight, clientHeight } = this.files;
        // Not while the tab is hidden: everything would look near the end.
        if ( clientHeight === 0 || scrollHeight - scrollTop - clientHeight > LOAD_AHEAD_PX ) return;
        this.loader.more();
    }

    showState () {
        if ( ! this.active ) return;
        const { loading, searching, paused, error } = this.loader.state;
        const hasRows = this.rows.length > 0 && ! this.isStale;
        this.files.setAttribute('aria-busy', String(loading));
        const link = (text, onClick) => el('button', { type: 'button', class: 'library-link-btn', text: t(text), on: { click: onClick } });
        const goOn = () => this.loader.more();
        let end = null;
        if ( error?.code === NOT_ENABLED ) {
            end = { text: t('library_search_unavailable') };
        } else if ( error ) {
            end = { text: hasRows ? t('library_search_failed') : errorText(error, 'library_search_failed'), action: link('retry', goOn) };
        } else if ( searching ) {
            end = { busy: true, text: t('library_still_searching'), action: link('library_stop', () => this.loader.pause()) };
        } else if ( paused ) {
            end = { text: t(hasRows ? 'library_search_stopped' : 'library_search_stopped_empty'), action: link('library_keep_searching', goOn) };
        } else if ( loading && (hasRows || this.notice.isConnected) ) {
            end = { text: t('loading') };
        }
        if ( hasRows ) {
            this.showEnd(this.tail, end);
        } else if ( end ) {
            if ( ! this.notice.isConnected ) {
                this.clearRows();
                this.files.append(this.notice);
            }
            this.showEnd(this.notice, end);
            this.tab.updateFooterStats();
        }
        if ( this.isComplete ) this.applied.total = this.rows.length;
        // Results come first: counting starts once there is something to say about them.
        if ( this.applied.uncounted && (searching || ! loading) ) this.countSoon();
        this.renderBar();
        if ( loading ) return;
        this.tab.updateFooterStats();
        this.loadIfNearEnd();
    }

    /** What is said where the results end, or in their place, with something to do about it. */
    showEnd (node, end) {
        // The same again as each page comes back empty: a button in it keeps the focus.
        if ( node.dataset.says === (end?.text ?? '') ) return;
        const focused = node.contains(document.activeElement);
        node.dataset.says = end?.text ?? '';
        node.replaceChildren(...(end ? [
            end.busy ? el('span', { class: 'library-spinner', 'aria-hidden': 'true' }) : null,
            el('span', { text: end.text }),
            end.action,
        ].filter(Boolean) : []));
        if ( ! focused ) return;
        const button = node.querySelector('button');
        if ( button ) button.focus({ preventScroll: true });
        else this.tab.focusListing();
    }

    // ---------------------------------------------- called by the Files tab

    /**
     * Whether a listing the tab is about to do has to wait: a refresh of the
     * folder behind the results. Going to a folder ends the search instead.
     */
    holdsRender (target, options = {}) {
        const refresh = !! (options.consistency || options.skipNavHistory || options.filterChange);
        if ( this.active && target === this.folder.path && refresh ) {
            this.folder.changed = true;
            return true;
        }
        if ( this.active ) {
            // The folder is about to be listed again anyway.
            this.folder.changed = false;
            this.close({ restore: target === this.folder.path });
        } else if ( target !== this.tab.currentPath ) {
            this.close({ restore: false });
        }
        return false;
    }

    /** Whether results are up, so that the folder can't be refreshed or added to now. */
    holdsChange () {
        if ( ! this.active ) return false;
        this.folder.changed = true;
        return true;
    }

    /** After a folder was listed: another one, or the same again. */
    folderChanged () {
        this.refusedIn = undefined;
        this.renderBar();
        if ( this.panelPath === this.tab.currentPath ) return;
        this.panelPath = this.tab.currentPath;
        this.panel.reset();
        if ( this.panelOpen ) this.count();
    }

    /** Shows the same results in another order or view. */
    redraw () {
        this.folder.changed = true;
        this.run({ repeat: true, recount: false });
    }

    /** The footer's count while results show, or null. */
    countText () {
        if ( ! this.active ) return null;
        const shown = this.rows.length;
        const { total } = this.applied;
        if ( ! total && ! this.isComplete ) return shown > 0 ? t('library_count_or_more', { count: shown }) : '';
        const count = this.isComplete ? shown : Math.max(total, shown);
        return t(count === 1 ? 'items_count_one' : 'items_count_other', { count: count.toLocaleString() });
    }

    /** The menu of the space around the results. */
    contextMenu () {
        return [{
            html: i18n('refresh'),
            onClick: () => this.run({ repeat: true }),
        }, {
            html: i18n('clear_search'),
            onClick: () => this.close(),
        }];
    }

    async showInFolder (item) {
        const folder = parent_path_for(item.path);
        this.tab.pushNavHistory(folder);
        await this.tab.renderDirectory(folder);
        this.tab.selectRowsWhere(row => row.getAttribute('data-uid') === item.uid);
    }

    /** Marks the folder behind the results for a refresh when it changes. */
    watchForChanges () {
        if ( this.watching || ! window.socket?.on ) return;
        this.watching = true;
        for ( const event of ['item.added', 'item.removed', 'item.renamed', 'item.moved', 'item.updated'] ) {
            window.socket.on(event, () => {
                if ( this.folder ) this.folder.changed = true;
            });
        }
    }

    // ------------------------------------------------------ bar and filters

    renderBar () {
        const { searchableFolder } = this;
        const everywhere = this.searchedFolder === null;
        this.bar.hidden = ! (this.active || this.panelOpen || this.refused || hasFilters(this.filters));
        this.scope.hidden = searchableFolder === null;
        this.scopeButtons.forEach((button, i) => {
            const pressed = (i === 1) === everywhere;
            button.classList.toggle('active', pressed);
            button.setAttribute('aria-pressed', String(pressed));
        });

        const chips = filterChips(this.filters, this.panel.typeOf);
        this.filterCount.hidden = chips.length === 0;
        this.filterCount.textContent = chips.length || '';
        const focused = [...this.chips.children].indexOf(document.activeElement);
        this.chips.replaceChildren(...chips.map(({ key, value, text }) => el('button', {
            type: 'button',
            class: 'library-chip',
            'aria-label': t('library_remove_filter', { filter: text }),
            on: { click: () => {
                this.filters = value === undefined ? removeFilter(this.filters, key) : toggleValue(this.filters, key, value);
                this.run();
            } },
        }, [
            el('span', { class: 'library-chip-label', text }),
            el('span', { class: 'library-chip-remove', icon: ICONS.close }),
        ])), ...(chips.length > 1 ? [el('button', {
            type: 'button',
            class: 'library-link-btn',
            text: t('library_clear_filters'),
            on: { click: () => {
                this.filters = {};
                this.run();
            } },
        })] : []));
        // Not the search box, which would bring up a phone's keyboard.
        if ( focused >= 0 ) (this.chips.children[Math.min(focused, chips.length - 1)] ?? this.filterButton).focus();

        const status = this.statusText();
        this.status.classList.toggle('is-loading', this.active && status === '' && this.applied.total === undefined && ! this.loader.state.error);
        // Set only when it changes, or a screen reader says it again.
        if ( this.status.textContent !== status ) this.status.textContent = status;
    }

    /** How many results there are, or what keeps that from being known; empty while they are counted. */
    statusText () {
        if ( ! this.active ) return this.refused ? t('library_search_unavailable') : '';
        const { indexing, sharesOmitted, error } = this.loader.state;
        const { total } = this.applied;
        if ( indexing ) return t('library_still_indexing');
        if ( total === undefined ) return '';
        // A count can be a moment behind the results.
        const count = Math.max(total ?? 0, this.rows.length);
        if ( error && count === 0 ) return '';
        // Too many to count in time.
        if ( total === null && count === 0 ) return '';
        const key = total === null ? 'library_results_or_more' : count === 1 ? 'library_result_one' : 'library_results';
        const results = t(key, { count: count.toLocaleString() });
        return sharesOmitted ? t('library_shares_omitted', { results }) : results;
    }

    togglePanel () {
        if ( this.panelOpen ) this.closePanel();
        else this.openPanel();
    }

    openPanel () {
        // The bar says why.
        if ( this.refused ) return;
        if ( window.matchMedia?.(SHEET_QUERY).matches ) {
            const titleId = uniqueId('library-filters-title');
            const sheet = mountDashboardOverlay({
                html: `<div class="dashboard-dialog dashboard-form-dialog library-filter-sheet" role="dialog" aria-modal="true" aria-labelledby="${titleId}" tabindex="-1">
                    <div class="dashboard-dialog-header">
                        <span class="dashboard-dialog-title" id="${titleId}">${i18n('library_filters')}</span>
                        <button type="button" class="dashboard-dialog-close" aria-label="${i18n('close')}">${ICONS.close}</button>
                    </div>
                    <div class="dashboard-dialog-body"></div>
                    <div class="dashboard-dialog-footer">
                        <button type="button" class="dashboard-dialog-btn dashboard-dialog-btn-primary">${i18n('done')}</button>
                    </div>
                </div>`,
                $container: this.tab.$el_window,
                returnFocusTo: this.filterButton,
                onDismiss: () => this.closePanel(),
            });
            sheet.$dialog.find('.dashboard-dialog-body').append(this.panel.root);
            sheet.$dialog.find('.dashboard-dialog-btn').on('click', () => this.closePanel());
            sheet.$dialog[0].focus({ preventScroll: true });
            this.sheet = sheet;
        } else {
            this.panelSlot.append(this.panel.root);
            this.panelSlot.hidden = false;
        }
        this.panelOpen = true;
        this.filesTab.classList.add('library-filters-open');
        this.filterButton.setAttribute('aria-expanded', 'true');
        this.filterButton.classList.add('active');
        this.renderBar();
        // The side panel takes some of the listing's width.
        this.tab.applyColumnWidths();
        this.panel.tidy();
        this.count({ total: typeof this.applied?.total !== 'number' });
    }

    closePanel ({ refocus = false } = {}) {
        if ( ! this.panelOpen ) return;
        this.panelOpen = false;
        this.filesTab.classList.remove('library-filters-open');
        this.sheet?.close();
        this.sheet = null;
        this.panelSlot.hidden = true;
        this.filterButton.setAttribute('aria-expanded', 'false');
        this.filterButton.classList.remove('active');
        this.tab.applyColumnWidths();
        this.renderBar();
        if ( refocus ) this.filterButton.focus();
    }
}
