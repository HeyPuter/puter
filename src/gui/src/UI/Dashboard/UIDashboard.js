/* eslint-disable no-invalid-this */
/* eslint-disable @stylistic/indent */
/**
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

import UIWindow from '../UIWindow.js';
import UIContextMenu from '../UIContextMenu.js';
import UIDashboardDialog from './UIDashboardDialog.js';
import UIWindowSaveAccount from '../UIWindowSaveAccount.js';
import UIAuthLogin from '../Auth/UIAuthLogin.js';
import apply_item_added_to_containers from '../../helpers/applyItemAddedToContainers.js';
import { clear_shared_param } from '../../helpers/parseSharedPath.js';
import { forgetIfSessionEnded } from '../../helpers/savedAccounts.js';
import { forgetWorkers, forgetWorkersAfterMove } from '../../helpers/trashWorkers.js';
import { reconnectAfterServerDisconnect } from '../../helpers/socketReconnect.js';
import UIDashboardNotifications from './UIDashboardNotifications.js';
import UIDashboardContactDialog from './UIDashboardContactDialog.js';
import {
    answerNotificationReceipts,
    notificationSocketAcks,
} from '../../helpers/notificationFeed.js';
/**
 * Creates and displays the Dashboard window.
 *
 * @param {Object} [options] - Configuration options for the dashboard
 * @returns {Promise<HTMLElement>} The dashboard window element
 *
 * @fires dashboard-will-open - Dispatched on window before dashboard renders.
 *   Extensions can use this to add custom tabs. The event detail contains { tabs: [] }
 *   where tabs is an array that extensions can push new tab objects to.
 *   Tab objects should have: id, label, icon (SVG string), html() function,
 *   and optionally init($el_window) and onActivate($el_window) methods.
 *
 * @fires dashboard-ready - Dispatched on window when dashboard is fully initialized and ready.
 *   The event detail contains { window: $el_window } where $el_window is the jQuery-wrapped
 *   dashboard window element. Extensions can listen for this event to add custom functionality.
 */

// Import tab modules
import TabHome from './TabHome.js';
import TabFiles from './TabFiles.js';
import TabApps from './TabApps.js';
import TabUsage from './TabUsage.js';
import TabAccount from './TabAccount.js';
import TabSecurity from './TabSecurity.js';
import TabNotifications, { notificationsTabEnabled } from './TabNotifications.js';
import teamBadgeHtml from './teamBadge.js';

// Registry of built-in tabs
const builtinTabs = () => [
    TabHome,
    TabApps,
    TabFiles,
    '-',
    TabUsage,
    TabAccount,
    TabSecurity,
    ...(notificationsTabEnabled(window.gui_params) ? [TabNotifications] : []),
];

async function UIDashboard (options) {
    // eslint-disable-next-line no-unused-vars
    options = options ?? {};

    // Mark dashboard mode on <body> so window chrome and notifications can adapt.
    $('body').addClass('dashboard-mode');

    // Create mutable tabs array from built-in tabs
    const tabs = builtinTabs();

    // Dispatch 'dashboard-will-open' event to allow extensions to add tabs
    window.dispatchEvent(new CustomEvent('dashboard-will-open', { detail: { tabs } }));

    // True if the untrusted route tab id (from the URL hash) names a real tab.
    // The routing paths below ignore unknown ids outright — this also keeps a
    // crafted hash (e.g. one containing a quote) from being interpolated into
    // a jQuery selector, which throws and would otherwise leave the
    // dashboard's event handlers unbound.
    const isKnownTabId = tab => tabs.some(t => t !== '-' && t.id === tab);

    // A share link names items only a real account can hold, so a temporary
    // session is never its recipient. It routes as a plain visit and is asked
    // to sign in below; the link stays in the address bar across the prompt
    // because login reloads on success, which brings it back for the account
    // that can actually see what it points at.
    const sharedLinkPaths = window.dashboard_initial_route?.shared ?? null;
    const sharedLinkNeedsLogin = Boolean(sharedLinkPaths && window.user?.is_temp);
    if ( sharedLinkNeedsLogin ) {
        window.dashboard_initial_route = { tab: 'apps', path: null };
    }

    // Tab to render active on open. Apps is the default (root URL / no hash);
    // Home is reached via #home. Fall back to Apps for an unknown/absent route.
    const routeTab = window.dashboard_initial_route?.tab;
    const initialTabId = isKnownTabId(routeTab) ? routeTab : 'apps';
    const sidebarCollapsed = localStorage.getItem('dashboard-sidebar-collapsed') === '1';

    let h = '';

    h += '<div class="dashboard">';

        // Mobile sidebar toggle
        h += `<button class="dashboard-sidebar-toggle" aria-label="${html_encode(i18n('open_menu', [], false))}" aria-expanded="false">`;
            h += '<span></span><span></span><span></span>';
        h += '</button>';

        // Scrim behind the mobile drawer; tap closes it
        h += '<div class="dashboard-sidebar-scrim"></div>';

        // Sidebar
        h += '<div class="dashboard-sidebar hide-scrollbar">';
            // Sidebar header with logo and collapse toggle
            h += '<div class="dashboard-sidebar-header">';
                h += '<div class="dashboard-sidebar-brand">';
                    h += `<div class="dashboard-sidebar-logo"><img class="dashboard-sidebar-logo-light" src="${window.icons['logo.svg']}" alt="Puter"><img class="dashboard-sidebar-logo-dark" src="${window.icons['logo-white.svg']}" alt="Puter"><span>Puter</span></div>`;
                    h += teamBadgeHtml(window.user);
                h += '</div>';
                h += `<button class="dashboard-sidebar-collapse-toggle" aria-label="${html_encode(i18n(sidebarCollapsed ? 'expand_sidebar' : 'collapse_sidebar', [], false))}" aria-expanded="${sidebarCollapsed ? 'false' : 'true'}">`;
                    h += `<img class="sidebar-toggle-close" src="${window.icons['sidebar-close.svg']}" alt="">`;
                    h += `<img class="sidebar-toggle-open" src="${window.icons['sidebar-open.svg']}" alt="">`;
                h += '</button>';
                // Mobile-only close button (the collapse toggle is desktop-only)
                h += `<button class="dashboard-sidebar-close" aria-label="${html_encode(i18n('close_menu', [], false))}">`;
                    h += '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
                h += '</button>';
            h += '</div>';
            // Navigation items container
            h += '<div class="dashboard-sidebar-nav hide-scrollbar">';
            for ( let i = 0; i < tabs.length; i++ ) {
                const tab = tabs[i];
                if ( tab === '-' ) {
                    h += '<hr class="dashboard-sidebar-separator">';
                    continue;
                }
                const isActive = tab.id === initialTabId ? ' active' : '';
                const tabHref = `#${tab.id}`;
                h += `<a class="dashboard-sidebar-item allow-native-ctxmenu${isActive}" href="${tabHref}" data-section="${tab.id}" data-tooltip="${html_encode(tab.label)}"${isActive ? ' aria-current="page"' : ''}>`;
                    h += tab.icon;
                    h += tab.label;
                h += '</a>';
            }
            h += '</div>';

            // User options button at bottom
            h += '<div class="dashboard-user-options">';
                // Named by the username even while the collapsed sidebar hides it.
                h += '<button type="button" class="dashboard-user-btn" aria-haspopup="menu" aria-labelledby="dashboard-user-name">';
                    h += `<div class="dashboard-user-avatar profile-pic" style="background-image: url(${window.user?.profile?.picture || window.icons['profile.svg']})"></div>`;
                    h += `<span class="dashboard-user-name username" id="dashboard-user-name">${window.html_encode(window.user?.username || i18n('user', [], false))}</span>`;
                    h += '<svg class="dashboard-user-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';
                h += '</button>';
            h += '</div>';
        h += '</div>';

        // Main content area
        h += '<div class="dashboard-content">';
        for ( let i = 0; i < tabs.length; i++ ) {
            const tab = tabs[i];
            if ( tab === '-' ) continue;
            const isActive = tab.id === initialTabId ? ' active' : '';
            h += `<div class="dashboard-section dashboard-section-${tab.id}${isActive}" data-section="${tab.id}">`;
            h += tab.html();
            h += '</div>';
        }
        h += '</div>';

    h += '</div>';

    const el_window = await UIWindow({
        title: 'Dashboard',
        app: 'dashboard',
        single_instance: true,
        is_fullpage: true,
        is_resizable: false,
        is_maximized: true,
        has_head: false,
        body_content: h,
        stay_on_top: false,
        window_class: 'window-dashboard',
        body_css: {
            height: '100%',
            overflow: 'hidden',
        },
    });

    const $el_window = $(el_window);

    // The active tab, shown by the class and announced by aria-current.
    const setActiveSidebarItem = ($item) => {
        $el_window.find('.dashboard-sidebar-item').removeClass('active').removeAttr('aria-current');
        $item.addClass('active').attr('aria-current', 'page');
    };

    // Remove `?ref=...` from the URL, keeping the path and tab hash (mirrors
    // UIDesktop). Replaced, not pushed, so Back leaves the dashboard.
    if ( window.url_query_params?.has('ref') ) {
        window.history.replaceState(null, document.title, window.location.pathname + window.location.hash);
    }

    // Restore sidebar collapsed state
    if ( sidebarCollapsed ) {
        $el_window.find('.dashboard-sidebar').addClass('collapsed');
    }

    // Set initial file path BEFORE tabs are initialized (so TabFiles.init() can use it)
    if ( window.dashboard_initial_route?.tab === 'files' && window.dashboard_initial_route?.path ) {
        window.dashboard_initial_file_path = window.dashboard_initial_route.path;
        // Consumed here like a share link: Files doesn't keep its folder in
        // the URL, so a path left there would be stale after the first move,
        // and Back or a reload would jump to it.
        window.history.replaceState(null, document.title, `${window.location.pathname}${window.location.search}#files`);
    } else if ( window.dashboard_initial_route?.tab === 'files' && window.dashboard_initial_route?.shared ) {
        // A share link: open Shared, and pick out the items it names once
        // the listing is up. Consumed here, so a reload shows Files plainly.
        window.dashboard_initial_file_path = window.shared_path;
        window.dashboard_initial_shared_paths = window.dashboard_initial_route.shared;
        clear_shared_param('#files');
    } else if ( window.dashboard_initial_route?.tab === 'files' && window.dashboard_initial_route?.file ) {
        // A `getShareLink()` link: Files picks out the file it names.
        window.dashboard_initial_linked_file = window.dashboard_initial_route.file;
        window.history.replaceState(null, document.title, `${window.location.pathname}#files`);
    }

    // Initialize all tabs
    for ( const tab of tabs ) {
        if ( tab.init ) {
            tab.init($el_window);
        }
    }

    // Account and Security decide some cards from the account's state when
    // they render (password and email for a temporary user, the token
    // button and 2FA for an unconfirmed email).
    const account_state = () => JSON.stringify([window.user?.email, window.user?.email_confirmed, window.user?.is_temp]);
    let rendered_account_state = account_state();
    const rerender_account_tabs = () => {
        rendered_account_state = account_state();
        for ( const tab of tabs ) {
            if ( tab.id !== 'account' && tab.id !== 'security' ) continue;
            $el_window.find(`.dashboard-section-${tab.id}`).html(tab.html());
            tab.init?.($el_window);
        }
    };

    // Saving a temporary account promotes this session's user in place.
    window.addEventListener('account-saved', () => {
        $el_window.find('.bento-save-account-warning').remove();
        rerender_account_tabs();
    });

    // Returning to the browser tab re-reads the account and then sends this
    // (see TabHome). An email change confirmed from its link in another tab
    // sends no socket event of its own, so it shows here; so does a temporary
    // account saved in another tab.
    window.addEventListener('puter:subscription:changed', () => {
        // Saved from another tab: Home's "Save session" has nothing left to save.
        if ( ! window.user?.is_temp ) $el_window.find('.bento-save-account-warning').remove();
        if ( account_state() !== rendered_account_state ) rerender_account_tabs();
    });

    // Dispatch 'dashboard-ready' event for extensions
    window.dispatchEvent(new CustomEvent('dashboard-ready', { detail: { window: $el_window } }));

    // =========================================================================
    // Socket initialization
    // In dashboard mode, UIDesktop is never loaded, so we create the socket here.
    // This runs inside the function (not at module level) to ensure window.gui_origin
    // and window.auth_token are already set.
    // =========================================================================
    window.socket = io(`${window.gui_origin}/`, {
        auth: {
            auth_token: window.auth_token,
            acks: notificationSocketAcks(),
        },
        transports: ['websocket', 'polling'],
        withCredentials: true,
    });
    answerNotificationReceipts(window.socket);
    reconnectAfterServerDisconnect(window.socket, () => window.auth_token);

    window.socket.on('error', (error) => {
        console.error('Dashboard Socket Error:', error);
    });

    window.socket.on('connect', function () {
        window.socket.emit('puter_is_actually_open');
    });

    window.socket.on('reconnect', function () {
        console.log('Dashboard Socket: Reconnected', window.socket.id);
    });

    window.socket.on('disconnect', () => {
        console.log('Dashboard Socket: Disconnected');
    });

    window.socket.on('reconnect_attempt', (attempt) => {
        console.log('Dashboard Socket: Reconnection Attempt', attempt);
    });

    window.socket.on('reconnect_error', (error) => {
        console.log('Dashboard Socket: Reconnection Error', error);
    });

    window.socket.on('reconnect_failed', () => {
        console.log('Dashboard Socket: Reconnection Failed');
    });

    // Confirming the email, here or in another tab, enables the token button
    // and the 2FA card.
    window.socket.on('user.email_confirmed', async () => {
        await window.refresh_user_data(window.auth_token);
        rerender_account_tabs();
    });

    // Upload/download progress tracking
    window.socket.on('upload.progress', (msg) => {
        if ( window.progress_tracker[msg.operation_id] ) {
            window.progress_tracker[msg.operation_id].cloud_uploaded += msg.loaded_diff;
            if ( window.progress_tracker[msg.operation_id][msg.item_upload_id] ) {
                window.progress_tracker[msg.operation_id][msg.item_upload_id].cloud_uploaded = msg.loaded;
            }
        }
    });

    window.socket.on('download.progress', (msg) => {
        if ( window.progress_tracker[msg.operation_id] ) {
            if ( window.progress_tracker[msg.operation_id][msg.item_upload_id] ) {
                window.progress_tracker[msg.operation_id][msg.item_upload_id].downloaded = msg.loaded;
                window.progress_tracker[msg.operation_id][msg.item_upload_id].total = msg.total;
            }
        }
    });

    // Notifications: the bell in the sidebar, its panel, and toasts for what
    // arrives live. Toasts share the desktop's container and styling.
    if ( $('.notification-container').length === 0 ) {
        $('body').append(`<div class="notification-container"><div class="notifications-close-all">${i18n('close_all')}</div></div>`);
    }
    // The title the unread count is prefixed onto, and what app windows
    // restore when they close; captured before either can change it.
    window.dashboard_base_title ??= document.title;
    const notifications = UIDashboardNotifications({ $el_window, socket: window.socket });

    // Trash status updates
    window.socket.on('trash.is_empty', async (msg) => {
        if ( typeof msg?.is_empty !== 'boolean' ) return;
        // Update sidebar Trash icon
        window.update_trash_icons(msg.is_empty);

        // Emptied elsewhere while this tab shows Trash: take its rows away.
        // Only the rows: the loading overlay lives in the listing too.
        const dashboard = window.dashboard_object;
        if ( msg.is_empty && dashboard && dashboard.currentPath === window.trash_path ) {
            dashboard.$el_window.find('.files-tab .files .item').remove();
            dashboard.syncEmptiedTrash?.();
        }
    });

    // =========================================================================
    // Item event handlers
    // Incremental DOM updates using UIDashboardFileItem for item creation and
    // direct jQuery manipulation for removals/updates. Mirrors UIDesktop's
    // approach but adapted for Dashboard's list-view structure.
    // =========================================================================

    // A row taken away from elsewhere: keep the footer's count and size in
    // step, and say the folder is empty when the Files listing just lost its
    // last row (rows can also sit in a file picker window).
    const remove_row = (el_row) => {
        const from_listing = !! window.dashboard_object?.$el_window?.find('.files-tab .files').get(0)?.contains(el_row);
        $(el_row).remove();
        if ( from_listing ) window.dashboard_object?.renderEmptyPlaceholderIfNeeded?.();
        window.dashboard_object?.updateFooterStats?.();
    };

    window.socket.on('item.moved', async (resp) => {
        // This tab's own moves included: they can change a worker's source path.
        forgetWorkersAfterMove(resp.path);
        if ( resp.original_client_socket_id === window.socket.id ) return;

        // Fade out the stale row at the item's OLD location only. A moved item
        // keeps its uid, so removing by uid would also match the row at the new
        // location — and when the destination is the directory currently in
        // view (e.g. after spring-loading a folder open mid-drag), that deletes
        // the freshly-added row instead of the stale one.
        const old_path = resp.old_path ?? resp.from_path;
        if ( old_path ) {
            // Narrow by uid first when the payload carries one (uids are
            // UUIDs, safe to interpolate into a selector) — a full-DOM scan
            // per socket event is O(rows) on the hot path. The uid matches
            // both the old and new rows, so still compare data-path (raw
            // value, compared rather than interpolated so quotes/special
            // characters in names can't break it) to pick the stale one.
            const $candidates = resp.uid ? $(`.item[data-uid='${resp.uid}']`) : $('.item');
            $candidates.filter(function () {
                return $(this).attr('data-path') === old_path;
            }).fadeOut(150, function () {
                remove_row(this);
            });
        }

        // Files' Back/Forward follows a folder moved elsewhere, and forgets
        // one moved to the Trash.
        if ( resp.is_dir && old_path && resp.path ) {
            const trashed = resp.path.startsWith(`${window.trash_path}/`);
            window.dashboard_object?.folderMoved?.(old_path, trashed ? null : resp.path);
        }

        // Create new item at destination if user is viewing that directory
        if ( window.UIDashboardFileItem ) {
            window.UIDashboardFileItem(resp);
        }
    });

    window.socket.on('item.removed', async (item) => {
        if ( item.original_client_socket_id === window.socket.id ) return;
        if ( item.descendants_only ) return;
        if ( item.is_dir && item.path ) window.dashboard_object?.folderMoved?.(item.path, null);

        // Match by uid when present (O(1) attribute selector; uids are UUIDs,
        // safe to interpolate) and fall back to a path scan for minimal
        // payloads — a removed item has exactly one row either way.
        const $rows = item.uid
            ? $(`.item[data-uid='${item.uid}']`)
            : $('.item').filter(function () {
                return $(this).attr('data-path') === item.path;
            });
        $rows.fadeOut(150, function () {
            remove_row(this);
        });
    });

    window.socket.on('item.renamed', async (item) => {
        // A rename can change a worker's source path.
        forgetWorkers();
        if ( item.original_client_socket_id === window.socket.id ) return;

        const $el = $(`.item[data-uid='${item.uid}']`);
        if ( $el.length === 0 ) return;

        // Files-tab rows go through the shared updater, which also refits
        // the name and keeps the entry their handlers use current.
        const $fileRows = $el.filter((_, el) => !! window.dashboard_object?.$el_window?.find('.files-tab').get(0)?.contains(el));
        if ( $fileRows.length ) window.UIDashboardFileItemUpdate?.($fileRows, item);
        const $others = $el.not($fileRows);

        // Update data attributes (raw values — .attr() stores literally)
        $others.attr('data-name', item.name);
        $others.attr('data-path', item.path);

        // Update displayed name
        $others.find('.item-name').text(item.name);
        $others.find('.item-name-editor').val(item.name);
    });

    window.socket.on('item.updated', async (item) => {
        // The owner hears of a rename as an update.
        forgetWorkers();
        if ( item.original_client_socket_id === window.socket.id ) return;

        // A file picker lists its folder again itself; re-sorted here, its
        // row would land in the Files tab.
        const $el = $(`.item[data-uid='${item.uid}']`).not('.file-picker .item');
        if ( $el.length === 0 ) return;

        // Delegate to the shared row updater (defined in TabFiles.init) so
        // this handler can't drift from renderItem's conventions — an inline
        // copy here once showed trashed items' raw UID instead of their
        // original name.
        window.UIDashboardFileItemUpdate?.($el, item);
    });

    window.socket.on('item.added', async (item) => {
        if ( !item || Object.keys(item).length === 0 ) return;
        if ( item.original_client_socket_id === window.socket.id ) return;

        if ( window.UIDashboardFileItem ) {
            window.UIDashboardFileItem(item);
        }

        // The Files tab above is the dashboard's own listing; file dialogs and
        // explorer windows opened over the dashboard are plain UIWindow item
        // containers and need the same update the desktop gives them.
        await apply_item_added_to_containers(item);
    });

    // Apply initial route from URL - activate the correct tab
    if ( window.dashboard_initial_route ) {
        // Activate the tab rendered active above, if not home: an unknown
        // tab id stays on the Apps default rather than being redirected,
        // but Apps still needs its activation.
        if ( initialTabId !== 'home' ) {
            const tabId = initialTabId;
            const $targetTab = $el_window.find(`.dashboard-sidebar-item[data-section="${tabId}"]`);

            // Only switch if the tab exists
            if ( $targetTab.length > 0 ) {
                setActiveSidebarItem($targetTab);
                $el_window.find('.dashboard-section').removeClass('active');
                $el_window.find(`.dashboard-section[data-section="${tabId}"]`).addClass('active');

                document.querySelector('.dashboard-content').setAttribute('class', 'dashboard-content');
                document.querySelector('.dashboard-content').classList.add(tabId);

                // Call onActivate if exists
                const tab = tabs.find(t => t.id === tabId);
                if ( tab?.onActivate ) {
                    tab.onActivate($el_window);
                }
            }
        }
    }

    if ( sharedLinkNeedsLogin ) {
        // Not awaited: the dashboard is already up underneath the cover page.
        UIAuthLogin({
            reload_on_success: true,
            page: true,
        }).then(() => {
            // Dismissed without signing in: drop the link rather than loop.
            if ( window.user?.is_temp ) clear_shared_param();
        });
    }

    // Handle browser back/forward navigation
    // This handler is called for both hashchange (manual hash changes) and popstate (back/forward)
    // A single back/forward fires BOTH popstate and hashchange; track the last
    // handled URL so the second event doesn't run onActivate (and its fetches) again.
    let lastHandledHref = window.location.href;
    const handleRouteChange = () => {
        if ( window.location.href === lastHandledHref ) return;
        // A traversal INTO an /app/<name> entry belongs to an open app
        // window (UIWindow's popstate handler restores/minimizes it), not
        // tab routing. lastHandledHref deliberately keeps the dashboard URL
        // underneath: traversing back out of the app returns to exactly
        // that URL and the equality check above skips re-routing (the
        // dashboard never actually left).
        if ( window.location.pathname.startsWith('/app/') ) return;
        lastHandledHref = window.location.href;
        const route = window.parseDashboardRoute();
        // Ignore unknown tab ids entirely (a stale bookmark hash, an in-page
        // anchor): switching the user to another tab out from under them was
        // never the behavior, and the early return also keeps untrusted
        // hashes out of the selectors below.
        if ( ! isKnownTabId(route.tab) ) return;
        const tab = route.tab;
        const filePath = route.path;
        notifications.close({ restoreFocus: false });
        // What was open over the tab being left goes with it, as on a
        // sidebar click: the phone drawer, a menu, Files' Share and
        // Properties, which act on its rows (their changes are already saved),
        // its image preview, and a dialog or the photo crop, each through its
        // own close button.
        setMobileSidebar(false);
        $('.context-menu').remove();
        $el_window.find('.share-modal-close, .item-props-close, .dashboard-dialog-overlay .dashboard-dialog-close, .profile-crop-close').trigger('click');
        if ( tab !== 'files' && TabFiles.previewOpen ) TabFiles.closeImagePreview();

        // Switch to correct tab
        const $targetTab = $el_window.find(`.dashboard-sidebar-item[data-section="${tab}"]`);
        if ( tab === 'home' ) {
            // Home tab
            setActiveSidebarItem($el_window.find('.dashboard-sidebar-item').first());
            $el_window.find('.dashboard-section').removeClass('active');
            $el_window.find('.dashboard-section').first().addClass('active');
            document.querySelector('.dashboard-content').setAttribute('class', 'dashboard-content');
        } else if ( $targetTab.length > 0 ) {
            setActiveSidebarItem($targetTab);
            $el_window.find('.dashboard-section').removeClass('active');
            $el_window.find(`.dashboard-section[data-section="${tab}"]`).addClass('active');
            document.querySelector('.dashboard-content').setAttribute('class', 'dashboard-content');
            document.querySelector('.dashboard-content').classList.add(tab);
        }

        // Refresh the tab we just switched to, mirroring the sidebar-click
        // handler — otherwise reaching a tab via browser back/forward leaves it
        // showing stale data because its onActivate never runs.
        const activeTab = tabs.find(t => t !== '-' && t.id === tab);
        if ( activeTab?.onActivate ) {
            activeTab.onActivate($el_window);
        }

        // Scroll content area to top
        $el_window.find('.dashboard-content').scrollTop(0);

        // A files link with a path opens that folder, as a step in Files' own
        // Back/Forward, and leaves the URL (see the initial route above).
        if ( tab === 'files' && filePath ) {
            const filesTab = tabs.find(t => t.id === 'files');
            if ( filesTab?.renderDirectory ) {
                filesTab.pushNavHistory?.(filePath);
                filesTab.renderDirectory(filePath, { skipUrlUpdate: true });
            }
            window.history.replaceState(null, document.title, `${window.location.pathname}${window.location.search}#files`);
            lastHandledHref = window.location.href;
        }
    };

    // Listen for both hashchange and popstate to handle all navigation scenarios
    window.addEventListener('hashchange', handleRouteChange);
    window.addEventListener('popstate', handleRouteChange);

    // Sidebar item click handler — only tab items ([data-section]); plain links
    // like the "Open Desktop" button navigate natively
    $el_window.on('click', '.dashboard-sidebar-item[data-section]', function (e) {
        // A modified click opens the tab's link in a new browser tab, natively.
        if ( e.metaKey || e.ctrlKey || e.shiftKey ) return;
        e.preventDefault();
        const $this = $(this);
        const section = $this.attr('data-section');
        notifications.close({ restoreFocus: false });

        // Update active sidebar item
        setActiveSidebarItem($this);

        // Update active content section
        $el_window.find('.dashboard-section').removeClass('active');
        $el_window.find(`.dashboard-section[data-section="${section}"]`).addClass('active');

        // Call onActivate for the tab if it exists
        const tab = tabs.find(t => t.id === section);
        if ( tab && tab.onActivate ) {
            tab.onActivate($el_window);
        }

        document.querySelector('.dashboard-content').setAttribute('class', 'dashboard-content');
        document.querySelector('.dashboard-content').classList.add(section);

        // Reflect the current tab in the hash. Root (no hash) defaults to Apps,
        // but selecting any tab — including Apps — shows its #tab. Only push a
        // new history entry when the hash actually changes, so re-clicking the
        // current tab doesn't stack duplicate entries that make Back a no-op.
        if ( window.location.hash !== `#${section}` ) {
            history.pushState(null, '', `#${section}`);
            lastHandledHref = window.location.href;
        }

        // Scroll content area to top
        $el_window.find('.dashboard-content').scrollTop(0);

        // Close sidebar on mobile after selection
        setMobileSidebar(false);
    });

    // =========================================================================
    // Mobile drawer
    // The sidebar becomes a modal drawer below 768px: scrim behind it, close
    // button in its header, Escape and swipe-left dismiss it. One helper keeps
    // the drawer, scrim, and toggle (incl. aria-expanded) in sync.
    // =========================================================================
    const $sidebar = $el_window.find('.dashboard-sidebar');
    const $scrim = $el_window.find('.dashboard-sidebar-scrim');
    const $sidebar_toggle = $el_window.find('.dashboard-sidebar-toggle');
    const drawerFocusables = () => $sidebar.find('a[href], button').filter(':visible:not(:disabled)');
    const setMobileSidebar = (open, { keepFocus = false } = {}) => {
        // Focus left inside a closing drawer would sit on hidden controls
        // (and fall to <body>); the toggle that reopens it takes it instead.
        const focusInside = ! open && ! keepFocus && $sidebar.hasClass('open') && $sidebar[0].contains(document.activeElement);
        const opening = open && ! $sidebar.hasClass('open');
        $sidebar.toggleClass('open', open);
        $scrim.toggleClass('open', open);
        $sidebar_toggle.toggleClass('open', open).attr('aria-expanded', open ? 'true' : 'false');
        if ( focusInside ) $sidebar_toggle[0].focus({ preventScroll: true });
        // The drawer is modal: focus starts on the current page's entry.
        if ( opening ) {
            const current = $sidebar.find('.dashboard-sidebar-item[aria-current="page"]')[0];
            (current ?? drawerFocusables()[0])?.focus({ preventScroll: true });
        }
    };

    // Widened past the breakpoint (a tablet turned to landscape), the drawer
    // is the desktop sidebar again, shown and no longer modal; focus in it
    // can stay where it is.
    window.matchMedia('(max-width: 768px)').addEventListener('change', (e) => {
        if ( ! e.matches && $sidebar.hasClass('open') ) setMobileSidebar(false, { keepFocus: true });
    });

    // Tab cycles inside the open drawer instead of reaching the content
    // behind the scrim.
    $sidebar.on('keydown', function (e) {
        if ( e.key !== 'Tab' || ! $sidebar.hasClass('open') ) return;
        const $focusables = drawerFocusables();
        if ( ! $focusables.length ) return;
        const first = $focusables[0];
        const last = $focusables[$focusables.length - 1];
        if ( e.shiftKey && document.activeElement === first ) {
            e.preventDefault();
            last.focus();
        } else if ( ! e.shiftKey && document.activeElement === last ) {
            e.preventDefault();
            first.focus();
        }
    });

    $el_window.on('click', '.dashboard-sidebar-toggle', function () {
        setMobileSidebar(!$sidebar.hasClass('open'));
    });

    $el_window.on('click', '.dashboard-sidebar-close, .dashboard-sidebar-scrim', function () {
        setMobileSidebar(false);
    });

    $(document).on('keydown.dashboard-mobile-sidebar', function (e) {
        if ( e.key === 'Escape' && $sidebar.hasClass('open') ) {
            setMobileSidebar(false);
        }
    });

    // Swipe-to-close: the drawer tracks a leftward drag 1:1 (scrim fading in
    // step), then commits past 35% width or a quick flick, else snaps back.
    // Transitions are suspended during the drag (.dragging) so releasing
    // animates from the finger's last position, not from fully-open.
    {
        const sidebar = $sidebar[0];
        const scrim = $scrim[0];
        let startX = 0, startY = 0, dx = 0, lastX = 0, lastT = 0, velocity = 0;
        let tracking = false, axis = null;

        sidebar.addEventListener('touchstart', (e) => {
            if ( ! sidebar.classList.contains('open') ) return;
            const t = e.touches[0];
            startX = lastX = t.clientX;
            startY = t.clientY;
            lastT = e.timeStamp;
            dx = 0; velocity = 0; axis = null;
            tracking = true;
        }, { passive: true });

        sidebar.addEventListener('touchmove', (e) => {
            if ( ! tracking ) return;
            const t = e.touches[0];
            const moveX = t.clientX - startX;
            const moveY = t.clientY - startY;
            // Lock to an axis on the first meaningful movement so vertical
            // scrolling inside the drawer never drags it sideways.
            if ( axis === null && (Math.abs(moveX) > 8 || Math.abs(moveY) > 8) ) {
                axis = Math.abs(moveX) > Math.abs(moveY) ? 'x' : 'y';
                if ( axis === 'x' ) {
                    sidebar.classList.add('dragging');
                    scrim.classList.add('dragging');
                }
            }
            if ( axis !== 'x' ) return;
            dx = Math.min(0, moveX);
            const dt = e.timeStamp - lastT;
            if ( dt > 0 ) velocity = (t.clientX - lastX) / dt;
            lastX = t.clientX;
            lastT = e.timeStamp;
            sidebar.style.transform = `translateX(${dx}px)`;
            scrim.style.opacity = Math.max(0, 1 + dx / sidebar.offsetWidth);
        }, { passive: true });

        const endDrag = () => {
            if ( ! tracking ) return;
            tracking = false;
            const shouldClose = axis === 'x'
                && (dx < -sidebar.offsetWidth * 0.35 || velocity < -0.4);
            // Re-enable transitions and drop inline styles in the same frame
            // as the class change so the drawer animates from where it is.
            sidebar.classList.remove('dragging');
            scrim.classList.remove('dragging');
            sidebar.style.transform = '';
            scrim.style.opacity = '';
            if ( shouldClose ) setMobileSidebar(false);
            axis = null; dx = 0;
        };
        sidebar.addEventListener('touchend', endDrag);
        sidebar.addEventListener('touchcancel', endDrag);
    }

    // Desktop sidebar collapse toggle
    $el_window.on('click', '.dashboard-sidebar-collapse-toggle', function () {
        const $sidebar = $el_window.find('.dashboard-sidebar');
        $sidebar.toggleClass('collapsed');
        const collapsed = $sidebar.hasClass('collapsed');
        localStorage.setItem('dashboard-sidebar-collapsed', collapsed ? '1' : '0');
        $(this)
            .attr('aria-label', i18n(collapsed ? 'expand_sidebar' : 'collapse_sidebar', [], false))
            .attr('aria-expanded', collapsed ? 'false' : 'true');
    });

    // Sidebar collapsed tooltips, for the keyboard as well as the pointer:
    // collapsed, an item shows its icon only.
    const $tooltip = $('<div class="dashboard-sidebar-tooltip"></div>').appendTo('body');
    $el_window.on('mouseenter focusin', '.dashboard-sidebar-item[data-tooltip]', function () {
        if ( ! $el_window.find('.dashboard-sidebar').hasClass('collapsed') ) return;
        // The drawer ignores the collapse and shows its labels.
        if ( window.matchMedia('(max-width: 768px)').matches ) return;
        const rect = this.getBoundingClientRect();
        $tooltip.text($(this).attr('data-tooltip'));
        $tooltip.css({
            top: rect.top + rect.height / 2 - $tooltip.outerHeight() / 2,
            left: rect.right + 8,
        });
        $tooltip.addClass('visible');
    });
    $el_window.on('mouseleave focusout', '.dashboard-sidebar-item[data-tooltip]', function () {
        $tooltip.removeClass('visible');
    });

    // Close sidebar when clicking outside. A press on the scrim is left to
    // its click handler: closing on touchstart drops the scrim's hit area
    // before the click, which then lands on whatever sits underneath.
    $el_window.on('mousedown touchstart', function (e) {
        if ( !$(e.target).closest('.dashboard-sidebar, .dashboard-sidebar-toggle, .dashboard-sidebar-scrim').length
            && $sidebar.hasClass('open') ) {
            setMobileSidebar(false);
        }
    });

    // User options button click handler
    $el_window.on('click', '.dashboard-user-btn', function () {
        const $btn = $(this);
        const $chevron = $btn.find('.dashboard-user-chevron');
        const pos = this.getBoundingClientRect();

        // Don't open if already open
        if ( $('.context-menu[data-id="dashboard-user-menu"]').length > 0 ) {
            return;
        }

        // Rotate chevron to point upwards
        $chevron.addClass('open');

        let items = [];

        // Save Session (if temp user)
        if ( window.user.is_temp ) {
            items.push({
                html: i18n('save_session'),
                icon: '<svg style="margin-bottom: -4px; width: 16px; height: 16px;" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><path d="M45.521,39.04L27.527,5.134c-1.021-1.948-3.427-2.699-5.375-1.679-.717,.376-1.303,.961-1.679,1.679L2.479,39.04c-.676,1.264-.635,2.791,.108,4.017,.716,1.207,2.017,1.946,3.42,1.943H41.993c1.403,.003,2.704-.736,3.42-1.943,.743-1.226,.784-2.753,.108-4.017ZM23.032,15h1.937c.565,0,1.017,.467,1,1.031l-.438,14c-.017,.54-.459,.969-1,.969h-1.062c-.54,0-.983-.429-1-.969l-.438-14c-.018-.564,.435-1.031,1-1.031Zm.968,25c-1.657,0-3-1.343-3-3s1.343-3,3-3,3,1.343,3,3-1.343,3-3,3Z" fill="var(--dashboard-warning-icon)"/></svg>',
                onClick: async function () {
                    UIWindowSaveAccount({
                        send_confirmation_code: false,
                        default_username: window.user.username,
                        window_options: {
                            backdrop: true,
                            close_on_backdrop_click: true,
                            parent_center: true,
                            stay_on_top: true,
                            has_head: false,
                        },
                    });
                },
            });
            items.push('-');
        }

        // Logged in users
        if ( window.logged_in_users.length > 0 ) {
            let users_arr = window.logged_in_users;

            // bring logged in user's item to top
            users_arr.sort(function (x, y) {
                return x.uuid === window.user.uuid ? -1 : y.uuid == window.user.uuid ? 1 : 0;
            });

            // create menu items for each user
            users_arr.forEach(l_user => {
                items.push({
                    html: l_user.username,
                    icon: l_user.username === window.user.username ? '✓' : '',
                    onClick: async function () {
                        if ( l_user.username === window.user.username ) {
                            return;
                        }
                        if ( await forgetIfSessionEnded(l_user) ) {
                            await UIDashboardDialog({
                                message: i18n('saved_account_session_ended', [l_user.username]),
                                tone: 'error',
                                $container: $el_window,
                                returnFocusTo: $btn.get(0),
                            });
                            return;
                        }
                        await window.update_auth_data(l_user.auth_token, l_user);
                        location.reload();
                    },
                });
            });

            items.push('-');

            items.push({
                html: i18n('add_another_account'),
                onClick: async function () {
                    await UIAuthLogin({
                        reload_on_success: true,
                        send_confirmation_code: false,
                        closeOnBackdrop: true,
                    });
                },
            });

            items.push('-');
        }

        // Build final menu items
        const menuItems = [
            ...items,
            // Developer
            {
                html: `${i18n('developers')}<svg style="width: 11px; height: 11px; margin-left:2px; margin-bottom:-1px;" height="32" viewBox="0 0 32 32" width="32" xmlns="http://www.w3.org/2000/svg"><path d="m26 28h-20a2.0027 2.0027 0 0 1 -2-2v-20a2.0027 2.0027 0 0 1 2-2h10v2h-10v20h20v-10h2v10a2.0027 2.0027 0 0 1 -2 2z"/><path d="m20 2v2h6.586l-8.586 8.586 1.414 1.414 8.586-8.586v6.586h2v-10z"/><path d="m0 0h32v32h-32z" fill="none"/></svg>`,
                html_active: `${i18n('developers')}<svg style="width: 11px; height: 11px; margin-left:2px; margin-bottom:-1px;" height="32" viewBox="0 0 32 32" width="32" xmlns="http://www.w3.org/2000/svg"><path d="m26 28h-20a2.0027 2.0027 0 0 1 -2-2v-20a2.0027 2.0027 0 0 1 2-2h10v2h-10v20h20v-10h2v10a2.0027 2.0027 0 0 1 -2 2z" style="fill: rgb(255, 255, 255);"/><path d="m20 2v2h6.586l-8.586 8.586 1.414 1.414 8.586-8.586v6.586h2v-10z" style="fill: rgb(255, 255, 255);"/><path d="m0 0h32v32h-32z" fill="none"/></svg>`,
                onClick: function () {
                    window.open('https://developer.puter.com', '_blank');
                },
            },
            // Contact Us
            {
                html: i18n('contact_us'),
                onClick: function () {
                    UIDashboardContactDialog({ $container: $el_window, returnFocusTo: $btn.get(0) });
                },
            },
            '-',
            // Log out
            {
                html: i18n('log_out'),
                onClick: async function () {
                    // Check for open windows
                    if ( $('.window-app').length > 0 ) {
                        const alert_resp = await UIDashboardDialog({
                            message: i18n('confirm_open_apps_log_out'),
                            tone: 'warning',
                            buttons: [
                                { label: i18n('cancel', [], false), value: false, type: 'quiet' },
                                {
                                    label: i18n('close_all_windows_and_log_out', [], false),
                                    value: 'close_and_log_out',
                                    type: 'primary',
                                },
                            ],
                            $container: $el_window,
                            returnFocusTo: $btn.get(0),
                        });
                        if ( alert_resp === 'close_and_log_out' ) {
                            window.logout();
                        }
                    } else {
                        window.logout();
                    }
                },
            },
        ];

        UIContextMenu({
            id: 'dashboard-user-menu',
            parent_element: $btn[0],
            position: {
                top: pos.top - 8,
                left: pos.left,
            },
            items: menuItems,
            onClose: () => {
                // Rotate chevron back to point downwards
                $chevron.removeClass('open');
            },
        });
    });

    return el_window;
}

export default UIDashboard;
