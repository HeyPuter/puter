// @vitest-environment jsdom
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

import { describe, expect, it, vi } from 'vitest';
import jQuery from '../../lib/jquery-3.6.1/jquery-3.6.1.min.js';

vi.mock('../UIWindowSaveAccount.js', () => ({ default: vi.fn() }));
vi.mock('../../helpers/dashboardAppLaunch.js', () => ({
    DESKTOP_URL: 'https://desktop.puter.com/',
    openAppInNewTab: vi.fn(),
    openSiteInNewTab: vi.fn(),
}));

globalThis.$ = jQuery;
globalThis.jQuery = jQuery;
globalThis.html_encode = value => jQuery('<div>').text(value).html();
globalThis.i18n = key => key;
window.icons = {};
window.launch_apps = { recent: [] };

const { default: TabHome, formatTrialEnd } = await import('./TabHome.js');
const { openAppInNewTab, openSiteInNewTab } = await import('../../helpers/dashboardAppLaunch.js');

describe('TabHome recently used', () => {
    const mount = () => {
        document.body.innerHTML = '<div class="window"><div class="bento-recent-apps-container"></div></div>';
        return $('.window');
    };

    it("doesn't call the list empty before it has loaded, and says when it couldn't", async () => {
        const $el_window = mount();
        $el_window.find('.bento-recent-apps-container').html(TabHome.html());
        expect($el_window.text()).not.toContain('no_recent_apps');

        $.ajax = vi.fn(() => Promise.reject(new Error('offline')));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await TabHome.loadRecentApps($el_window);
        expect($el_window.text()).toContain('apps_load_failed');

        $.ajax = vi.fn(async () => ({ recent: [] }));
        await TabHome.loadRecentApps($el_window);
        expect($el_window.text()).toContain('no_recent_apps');
    });
});

describe('TabHome launch apps request', () => {
    it('shares the in-flight request until it settles', async () => {
        document.body.innerHTML =
            '<div class="window"><div class="bento-recent-apps-container"></div></div>';
        let answer;
        const request = new Promise((resolve) => {
            answer = resolve;
        });
        $.ajax = vi.fn(() => request);

        const loading = TabHome.loadRecentApps($('.window'));
        expect(window.launch_apps_request).toBe(request);
        answer({ recommended: [], recent: [] });
        await loading;
        expect(window.launch_apps_request).toBeNull();
    });
});

describe('TabHome recent app clicks', () => {
    it('opens an app in a new tab at its own URL, and a website shortcut at its site', () => {
        window.launch_apps = { recent: [
            { name: 'notes', title: 'Notes', target_link: '' },
            { name: 'site', title: 'Site', target_link: 'https://site.example/' },
        ] };
        document.body.innerHTML = `<div class="window">${TabHome.html()}</div>`;
        const $el_window = $('.window');
        $.ajax = vi.fn(() => new Promise(() => {}));
        vi.spyOn(TabHome, 'loadUsageData').mockImplementation(async () => {});
        vi.spyOn(window, 'open').mockImplementation(() => null);
        TabHome.init($el_window);

        $el_window.find('.bento-recent-app[data-app-name="notes"]')[0].click();
        expect(openAppInNewTab).toHaveBeenCalledWith('notes');
        expect(window.open).not.toHaveBeenCalled();

        $el_window.find('.bento-recent-app[data-app-name="site"]')[0].click();
        expect(window.open).toHaveBeenCalledWith('https://site.example/', '_blank', 'noopener,noreferrer');
        expect(openAppInNewTab).toHaveBeenCalledTimes(1);
    });
});

describe('TabHome Open Desktop card', () => {
    const mount = () => {
        document.body.innerHTML = `<div class="window">${TabHome.html()}</div>`;
        const $el_window = $('.window');
        $.ajax = vi.fn(() => new Promise(() => {}));
        vi.spyOn(TabHome, 'loadUsageData').mockImplementation(async () => {});
        TabHome.init($el_window);
        return $el_window.find('.bento-desktop')[0];
    };
    const click = (card, init) => {
        const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...init });
        card.dispatchEvent(event);
        return event;
    };

    it('links to the desktop and opens it signed in on a plain click', () => {
        openSiteInNewTab.mockReturnValue(Promise.resolve());
        const card = mount();
        expect(card.getAttribute('href')).toBe('https://desktop.puter.com/');

        expect(click(card).defaultPrevented).toBe(true);
        expect(openSiteInNewTab).toHaveBeenCalledTimes(1);
        expect(openSiteInNewTab).toHaveBeenCalledWith('https://desktop.puter.com/');
    });

    it('stays a plain link on a modified click, or when the tab was refused', () => {
        openSiteInNewTab.mockReset();
        const card = mount();
        expect(click(card, { metaKey: true }).defaultPrevented).toBe(false);
        expect(openSiteInNewTab).not.toHaveBeenCalled();

        openSiteInNewTab.mockReturnValue(null);
        expect(click(card).defaultPrevented).toBe(false);
    });
});

describe('TabHome plan card', () => {
    const render = async (answer, user = {}) => {
        document.body.innerHTML = `<div class="window">${TabHome.html()}</div>`;
        window.user = user;
        globalThis.puter = { authToken: 't' };
        globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => answer }));
        const $el_window = $('.window');
        await TabHome._renderPlanCard($el_window);
        const text = (name) => $el_window.find(`.bento-plan-${name}`).text();
        return { name: text('name'), badge: text('badge'), link: $el_window.find('.bento-plan-upgrade').css('display') !== 'none' };
    };
    const TEAM_PLAN = { subscription: null, teamPlan: { name: 'Corporate' } };

    it("names a plan the account's team was given", async () => {
        expect(await render({ subscription: null })).toEqual({ name: 'free', badge: 'plan_upgrade_hint', link: true });
        // An owner may still buy a plan; a seat may not.
        expect(await render(TEAM_PLAN)).toEqual({ name: 'Corporate', badge: 'plan_current', link: true });
        expect(await render(TEAM_PLAN, { team: { uid: 't-1', name: 'Acme' } }))
            .toEqual({ name: 'Corporate', badge: 'plan_current', link: false });
    });

    it('shows a bought plan over it', async () => {
        const subscription = { tier: 'basic', status: 'active', offering: { name_en: 'Basic' } };
        expect((await render({ ...TEAM_PLAN, subscription })).name).toBe('Basic');
    });
});

describe('formatTrialEnd', () => {
    const at = (day, hour) => new Date(2026, 10, day, hour).getTime();

    it('counts calendar days, so the countdown agrees with the date', () => {
        // Ends at 3pm today: today, not "1 day left".
        expect(formatTrialEnd(at(8, 15), at(8, 9)).days).toBe(0);
        // Ends tomorrow at 11am: one day, not two.
        expect(formatTrialEnd(at(9, 11), at(8, 9)).days).toBe(1);
        expect(formatTrialEnd(at(9, 11), at(8, 23)).days).toBe(1);
        expect(formatTrialEnd(at(15, 0), at(8, 23)).days).toBe(7);
    });

    it('reads an end that has passed as today', () => {
        expect(formatTrialEnd(at(7, 12), at(8, 9)).days).toBe(0);
    });

    it('has nothing to say without an end date', () => {
        expect(formatTrialEnd(undefined)).toBeNull();
        expect(formatTrialEnd(NaN)).toBeNull();
    });
});
