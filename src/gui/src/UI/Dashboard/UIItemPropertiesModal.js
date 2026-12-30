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

import item_icon from '../../helpers/itemIcon.js';
import UIDashboardDialog from './UIDashboardDialog.js';
import forget_parent_listing from '../../helpers/forgetParentListing.js';
import { isOverlayOnTop } from './dashboardOverlay.js';
import { formatRelativeTime } from '../../i18n/formatTime.js';
import { is_owned_by_me, owner_of_path } from '../../helpers/pathOwner.js';
import { avatarHue, avatarInitial } from '../../helpers/shareAvatar.js';
import { avatarUserAttr, paintAvatars } from '../../helpers/profilePictures.js';
import { canWrite } from './library/access.js';
import { createDetailsTab } from './library/detailsTab.js';
import { showChangedFile } from './library/fileChanged.js';
import { libraryEnabled, loadPreview } from './library/libraryClient.js';
import { createVersionsTab } from './library/versionsTab.js';

const { html_encode } = window;

// Gives each open dialog its own document keydown namespace, so closing one
// doesn't unbind another's Escape.
let modal_seq = 0;

const closeIcon = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;

/**
 * Adds a labelled row to the general-properties list, but only when the value
 * is present — mirrors the original properties window, which hid empty fields.
 *
 * @param {jQuery} $list - The <dl> the row is appended to
 * @param {string} labelHtml - Field label (already safe/encoded)
 * @param {string} valueHtml - Pre-encoded HTML for the value cell
 * @param {string} [row] - Names the row, to find it again
 */
function addRow ($list, labelHtml, valueHtml, row = '') {
    if ( valueHtml === undefined || valueHtml === null || valueHtml === '' ) return;
    $list.append(`
        <div class="item-props-row" data-row="${row}">
            <dt class="item-props-label">${labelHtml}</dt>
            <dd class="item-props-value">${valueHtml}</dd>
        </div>
    `);
}

/**
 * A person's avatar and username, for a value cell.
 *
 * @param {string} username
 * @returns {string} markup
 */
const person_html = (username) => '<span class="item-props-person">'
    + `<span class="item-props-avatar" style="--share-avatar-hue: ${avatarHue(username)}"${avatarUserAttr(username)} aria-hidden="true">${html_encode(avatarInitial(username))}</span>`
    + `<span class="enable-user-select">${html_encode(username)}</span>`
    + '</span>';

/**
 * A responsive, from-scratch item-properties modal for the Dashboard's Files
 * tab. Unlike UIWindowItemProperties (which spawns a desktop UIWindow), this
 * renders a self-contained overlay that behaves as a centered card on desktop
 * and a bottom sheet on mobile, styled with the dashboard's design tokens.
 *
 * @param {Object} opts
 * @param {string} opts.name - Display name of the item
 * @param {string} opts.path - Full path of the item
 * @param {string} [opts.uid] - UID of the item; looked up from the path when omitted
 * @param {'general'|'details'|'versions'} [opts.tab] - Tab to open on
 * @param {jQuery} [opts.$container] - Element to append the overlay to (defaults to <body>)
 * @param {() => void} [opts.onDetailsChanged] - After one of the item's details was saved
 * @returns {{ close: () => void }}
 */
export default function UIItemPropertiesModal ({ name, path: item_path, uid, tab: initial_tab, $container, onDetailsChanged }) {
    const $root = $container && $container.length ? $container : $('body');
    const el_previous_focus = document.activeElement;
    const keydown_ns = `keydown.item-props-${++modal_seq}`;
    const has_details = libraryEnabled('metadata');
    const has_file_versions = libraryEnabled('versions');
    let details_tab = null;
    let versions_tab = null;

    const $overlay = $(`
        <div class="item-props-overlay">
            <div class="item-props-modal" role="dialog" aria-modal="true" tabindex="-1" aria-label="${html_encode(name)} ${i18n('properties')}">
                <div class="item-props-header">
                    <div class="item-props-title">
                        <span class="item-props-title-icon"></span>
                        <div class="item-props-title-text">
                            <span class="item-props-title-name enable-user-select">${html_encode(name)}</span>
                            <span class="item-props-title-sub">${i18n('properties')}</span>
                        </div>
                    </div>
                    <button class="item-props-close" aria-label="${i18n('close')}" title="${i18n('close')}">${closeIcon}</button>
                </div>
                <div class="item-props-tabs" role="tablist">
                    <button class="item-props-tab item-props-tab-active" role="tab" aria-selected="true" data-tab="general">${i18n('general')}</button>
                    ${has_details ? `<button class="item-props-tab item-props-tab-details" role="tab" aria-selected="false" data-tab="details">${i18n('library_details')}</button>` : ''}
                    <button class="item-props-tab item-props-tab-versions" role="tab" aria-selected="false" data-tab="versions">${i18n('versions')}</button>
                </div>
                <div class="item-props-body enable-user-select">
                    <div class="item-props-panel item-props-panel-active" role="tabpanel" data-tab="general">
                        <dl class="item-props-list" aria-busy="true"><div class="item-props-empty">${i18n('loading')}</div></dl>
                    </div>
                    ${has_details ? `<div class="item-props-panel" role="tabpanel" data-tab="details"><div class="item-props-empty">${i18n('loading')}</div></div>` : ''}
                    <div class="item-props-panel" role="tabpanel" data-tab="versions">
                        <div class="item-props-versions"></div>
                    </div>
                </div>
            </div>
        </div>
    `);

    $root.append($overlay);

    const el_modal = $overlay.find('.item-props-modal').get(0);

    // Reveal after paint so the CSS transition (fade + scale/slide) runs.
    requestAnimationFrame(() => {
        $overlay.addClass('item-props-show');
        el_modal.focus({ preventScroll: true });
    });

    let closed = false;
    const close = () => {
        if ( closed ) return;
        closed = true;
        details_tab?.destroy();
        versions_tab?.destroy();
        $overlay.removeClass('item-props-show');
        $(document).off(keydown_ns);
        setTimeout(() => $overlay.remove(), 200);
        if ( el_previous_focus && document.body.contains(el_previous_focus) ) {
            el_previous_focus.focus({ preventScroll: true });
        }
    };

    // -- Dismissal wiring --
    $overlay.on('click', '.item-props-close', close);
    // Backdrop close goes by where the press started: a text selection dragged
    // out of the card registers its click on the overlay.
    let backdrop_pressed = false;
    $overlay.on('mousedown', function (e) {
        backdrop_pressed = e.target === $overlay[0];
    });
    $overlay.on('click', function (e) {
        if ( e.target === $overlay[0] && backdrop_pressed ) close();
    });
    $(document).on(keydown_ns, function (e) {
        if ( e.key === 'Escape' && isOverlayOnTop($overlay[0]) ) close();
    });

    // Keep Tab cycling inside the dialog while it's up.
    $overlay.on('keydown', function (e) {
        if ( e.key !== 'Tab' ) return;
        const focusables = $overlay.find('button, a[href], input, select, textarea').filter(':visible:not(:disabled)');
        if ( ! focusables.length ) return;
        const first = focusables.get(0);
        const last = focusables.get(focusables.length - 1);
        if ( focusables.index(document.activeElement) === -1 ) {
            e.preventDefault();
            (e.shiftKey ? last : first).focus();
        } else if ( e.shiftKey && document.activeElement === first ) {
            e.preventDefault();
            last.focus();
        } else if ( ! e.shiftKey && document.activeElement === last ) {
            e.preventDefault();
            first.focus();
        }
    });

    // -- Tab switching --
    const show_tab = (tab) => {
        $overlay.find('.item-props-tab').each(function () {
            const active = $(this).attr('data-tab') === tab;
            $(this).toggleClass('item-props-tab-active', active).attr('aria-selected', active ? 'true' : 'false');
        });
        $overlay.find('.item-props-panel').removeClass('item-props-panel-active');
        $overlay.find(`.item-props-panel[data-tab="${tab}"]`).addClass('item-props-panel-active');
        if ( tab === 'details' ) details_tab?.show();
        if ( tab === 'versions' ) versions_tab?.show();
    };
    $overlay.on('click', '.item-props-tab', function () {
        show_tab($(this).attr('data-tab'));
    });
    if ( initial_tab ) show_tab(initial_tab);

    /** The header and General follow a restore of another version. */
    const show_restored = async (fsentry, { size, modified }) => {
        const value_of = (row) => $list.find(`[data-row="${row}"] .item-props-value`);
        value_of('size').text(window.byte_format(size));
        value_of('modified').text(formatRelativeTime(modified * 1000, Date.now(), window.locale));
        const $icon = $overlay.find('.item-props-title-icon');
        if ( ! fsentry.type?.startsWith('image/') || ! $icon.length ) return;
        try {
            const blob = await loadPreview(item_uid);
            if ( closed ) return;
            const url = URL.createObjectURL(blob);
            const image = new Image();
            image.alt = '';
            image.onload = image.onerror = () => URL.revokeObjectURL(url);
            image.src = url;
            $icon.empty().append(image);
        } catch {
            const icon = await item_icon({ ...fsentry, thumbnail: null });
            $icon.html(`<img src="${html_encode(icon.image)}" alt="">`);
        }
    };

    const show_late_error = message => UIDashboardDialog({ message: html_encode(message), tone: 'error', $container: $root });

    const add_library_tabs = (fsentry) => {
        const file_path = fsentry.path ?? item_path;
        const file = { uid: item_uid, path: file_path, name: fsentry.name, type: fsentry.type, isDir: fsentry.is_dir };
        // A shared file looked up by uid comes back with a path outside its shared folder.
        const can_write = canWrite(item_path);
        const panel_of = (tab) => $overlay.find(`.item-props-panel[data-tab="${tab}"]`)[0];
        // Picked while the file was still being looked up, a tab fills now.
        const fill = (tab, panel) => {
            if ( panel.classList.contains('item-props-panel-active') ) tab.show();
        };
        const create_details = () => {
            details_tab?.destroy();
            details_tab = createDetailsTab({
                panel: panel_of('details'),
                file: { ...file, path: item_path },
                canWrite: can_write,
                onChanged: onDetailsChanged,
                onLateError: show_late_error,
            });
            fill(details_tab, panel_of('details'));
        };
        if ( has_details ) create_details();
        if ( ! has_file_versions || fsentry.is_dir ) return;
        // Earlier versions are for those who can change the file.
        can_write.then((writable) => {
            if ( closed ) return;
            if ( ! writable ) {
                if ( $overlay.find('.item-props-tab-versions').hasClass('item-props-tab-active') ) show_tab('general');
                $overlay.find('.item-props-tab-versions').remove();
                return;
            }
            // Only the owner's account has a say in what is kept.
            const $account = $root.find('.dashboard-sidebar-item[data-section="account"]');
            const has_settings = $account.length > 0 && is_owned_by_me(fsentry.path ?? item_path);
            versions_tab = createVersionsTab({
                panel: $versions[0],
                file,
                person: username => $(person_html(username))[0],
                $container: $root,
                onLateError: show_late_error,
                onSettings: has_settings
                    ? () => {
                        close();
                        $account.trigger('click');
                    }
                    : undefined,
                onRestored: (entry) => {
                    showChangedFile(entry);
                    if ( ! closed ) show_restored(fsentry, entry);
                    // The preview and the values read from the photo were the other version's.
                    if ( has_details && ! closed ) create_details();
                },
            });
            fill(versions_tab, panel_of('versions'));
        });
    };

    const $list = $overlay.find('.item-props-list');
    const $versions = $overlay.find('.item-props-versions');

    // The folder-background menu knows only the path it was opened on, so
    // address the entry by uid when we have one and fall back to the path.
    let item_uid = uid;

    puter.fs.stat({
        ...(uid ? { uid } : { path: item_path }),
        returnSubdomains: true,
        returnPermissions: true,
        returnVersions: true,
        returnSize: true,
        consistency: 'eventual',
        success: async (fsentry) => {
            if ( closed ) return;

            item_uid = item_uid ?? fsentry.uid ?? fsentry.id;

            // Icon
            try {
                const icon = await item_icon(fsentry);
                if ( icon?.image ) {
                    $overlay.find('.item-props-title-icon')
                        .html(`<img src="${html_encode(icon.image)}" alt="">`);
                }
            } catch { /* icon is best-effort */ }

            // Directories have no version history — drop the tab entirely,
            // leaving General showing if Versions was picked meanwhile.
            if ( fsentry.is_dir ) {
                const $dropped = $overlay.find('.item-props-tab-versions').remove();
                if ( $dropped.hasClass('item-props-tab-active') ) show_tab('general');
            }
            if ( has_details || has_file_versions ) add_library_tabs(fsentry);

            $list.empty().attr('aria-busy', 'false');
            addRow($list, i18n('name'), html_encode(fsentry.name));
            addRow($list, i18n('path'), html_encode(item_path));

            // Only worth a row when the item is someone else's.
            const owner = owner_of_path(fsentry.path ?? item_path);
            if ( owner && owner !== window.user?.username ) {
                addRow($list, i18n('share_owner'), person_html(owner));
            }

            if ( fsentry.metadata ) {
                try {
                    const metadata = JSON.parse(fsentry.metadata);
                    if ( metadata.original_name ) {
                        addRow($list, i18n('original_name'), html_encode(metadata.original_name));
                    }
                    if ( metadata.original_path ) {
                        addRow($list, i18n('original_path'), html_encode(metadata.original_path));
                    }
                } catch { /* metadata is not always valid JSON */ }
            }

            if ( fsentry.shortcut_to && fsentry.shortcut_to_path ) {
                addRow($list, i18n('shortcut_to'), html_encode(fsentry.shortcut_to_path));
            }

            addRow($list, 'UID', html_encode(fsentry.id));
            addRow($list, i18n('type'),
                fsentry.is_dir ? i18n('directory') : (fsentry.type ? html_encode(fsentry.type) : '-'));
            addRow($list, i18n('size'),
                (fsentry.size === null || fsentry.size === undefined) ? '-' : html_encode(window.byte_format(fsentry.size)), 'size');
            addRow($list, i18n('modified'),
                fsentry.modified === 0 ? '-' : html_encode(formatRelativeTime(fsentry.modified * 1000, Date.now(), window.locale)), 'modified');
            addRow($list, i18n('created'),
                fsentry.created === 0 ? '-' : html_encode(formatRelativeTime(fsentry.created * 1000, Date.now(), window.locale)));

            // Worker (published .js files)
            if ( fsentry.path?.endsWith('.js') && fsentry.workers?.length > 0 ) {
                const worker_url = fsentry.workers[0].address;
                addRow($list, i18n('worker'),
                    `<a target="_blank" rel="noopener" href="${html_encode(worker_url)}">${html_encode(worker_url)}</a>`);
            }

            // Associated websites (with disassociate action)
            if ( fsentry.subdomains && fsentry.subdomains.length > 0 ) {
                const websitesHtml = fsentry.subdomains.map(subdomain => `
                    <p class="item-props-website-entry" data-uuid="${html_encode(subdomain.uuid)}">
                        <a target="_blank" rel="noopener" href="${html_encode(subdomain.address)}">${html_encode(subdomain.address)}</a>
                        <button type="button" class="item-props-disassociate" data-uuid="${html_encode(subdomain.uuid)}" data-subdomain="${html_encode(window.extractSubdomain(subdomain.address))}">${i18n('disassociate')}</button>
                    </p>
                `).join('');
                addRow($list, i18n('associated_websites'), websitesHtml);
            }

            // Versions
            if ( ! fsentry.is_dir && ! has_file_versions ) {
                if ( fsentry.versions && fsentry.versions.length > 0 ) {
                    fsentry.versions.slice().reverse().forEach(version => {
                        $versions.append(`
                            <div class="item-props-version-entry">
                                <span class="item-props-version-meta">${version.user?.username ? `${person_html(version.user.username)} &bull; ` : ''}${html_encode(formatRelativeTime(version.timestamp * 1000, Date.now(), window.locale))}</span>
                                <span class="item-props-version-id">${html_encode(version.id)}</span>
                            </div>
                        `);
                    });
                    paintAvatars($versions[0]);
                } else {
                    $versions.html(`<div class="item-props-empty">-</div>`);
                }
            }
            paintAvatars($list[0]);

            // Disassociate handler
            $overlay.on('click', '.item-props-disassociate', function () {
                const $link = $(this);
                if ( $link.prop('disabled') ) return;
                $link.prop('disabled', true);
                const subdomain = $link.attr('data-subdomain');
                puter.hosting.update(subdomain, null).then(() => {
                    const $entry = $link.closest('.item-props-website-entry');
                    const $row = $entry.closest('.item-props-row');
                    $entry.remove();
                    // Rows inside the folder carry addresses under the site:
                    // work them out again without it (another site may still
                    // serve them).
                    if ( Array.isArray(window.sites) ) {
                        window.sites = window.sites.filter((site) => site.subdomain !== subdomain);
                    }
                    $('.item').each(function () {
                        const path = this.dataset.path ?? '';
                        if ( ! path.startsWith(`${item_path}/`) ) return;
                        const url = window.determine_website_url?.(path) || '';
                        $(this).attr('data-website_url', url)
                            .find('.item-has-website-url-badge').css('display', url ? 'block' : 'none');
                    });
                    // The focused button just left the DOM; keep focus in the dialog.
                    el_modal.focus({ preventScroll: true });
                    if ( $row.find('.item-props-website-entry').length > 0 ) return;
                    $row.remove();
                    // The item serves no website any more: drop its badge from
                    // every row, and from the entry its menu and the next
                    // listing read, which would offer no Publish and put it back.
                    $('.item').filter(function () {
                        return $(this).attr('data-uid') === item_uid;
                    }).each(function () {
                        const row_fsentry = $(this).data('fsentry');
                        if ( row_fsentry ) row_fsentry.has_website = false;
                    }).attr('data-has_website', '0').find('.item-has-website-badge').fadeOut(200);
                    forget_parent_listing(item_path);
                    window.update_sites_cache?.();
                }).catch((err) => {
                    $link.prop('disabled', false);
                    UIDashboardDialog({
                        message: err?.message ? html_encode(err.message) : i18n('error_unknown_cause'),
                        tone: 'error',
                        $container: $root,
                        returnFocusTo: $link.get(0),
                    });
                });
            });
        },
        error: () => {
            if ( closed ) return;
            // Still marked busy, the list's error would go unannounced.
            const failed = `<div class="item-props-empty">${i18n('error_unknown_cause')}</div>`;
            $list.attr('aria-busy', 'false').html(failed);
            $versions.html(failed);
            $overlay.find('.item-props-panel[data-tab="details"]').html(failed);
        },
    })
        // The error callback renders the failure; the promise rejects with it too.
        .catch(() => {});

    return { close };
}
