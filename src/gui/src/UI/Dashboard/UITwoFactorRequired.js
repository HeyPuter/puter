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

import UIDashboard2FASetupDialog from './UIDashboard2FASetupDialog.js';
import UIDashboardDialog from './UIDashboardDialog.js';

const t = (key) => i18n(key, [], false);

/**
 * Tells an account its team holds to 2FA to set it up, and opens the setup.
 * Comes back when the setup is closed unfinished; logging out is the only
 * other way past it.
 *
 * @returns {Promise<boolean>} True once the account may go on, false when the
 *   user logged out.
 */
export default async function UITwoFactorRequired () {
    // Also ends when the rule is turned off, or 2FA on in another tab.
    while ( window.user?.requires2faSetup ) {
        const choice = await UIDashboardDialog({
            title: t('two_factor_required_title'),
            message: i18n('two_factor_required_message'),
            tone: 'warning',
            buttons: [
                { label: t('log_out'), value: 'logout', type: 'quiet' },
                { label: t('two_factor_required_setup'), value: 'setup', type: 'primary' },
            ],
            dismissible: false,
            aboveWindows: true,
        });
        if ( choice === 'logout' ) {
            window.logout();
            return false;
        }
        if ( await UIDashboard2FASetupDialog({ aboveWindows: true }) ) return true;
        await window.refresh_user_data(window.auth_token);
    }
    return true;
}
