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

import { t } from './dom.js';

/** What the API's refusals say to people, by error code. */
const MESSAGES = {
    access_denied: 'library_error_access',
    forbidden: 'library_error_access',
    subject_does_not_exist: 'library_error_gone',
    not_found: 'library_error_gone',
    // Whoever owns it doesn't have this part.
    not_enabled: 'library_error_no_details',
    conflict: 'library_error_busy_item',
    invalid_metadata: 'library_error_value',
    metadata_too_large: 'library_error_too_much',
    storage_limit_reached: 'library_error_storage',
    NOT_ENOUGH_SPACE: 'library_error_storage',
    too_many_requests: 'library_error_too_fast',
    version_archived: 'library_version_archived',
    version_not_found: 'library_error_version_gone',
    versions_unavailable: 'library_no_versions_kept',
    write_target_changed: 'library_replace_moved',
};

/**
 * Whether the API said no. Any other failure, such as an answer that never
 * came, leaves open whether the request was carried out.
 *
 * @param {{ code?: string }|undefined} err
 */
export const isRefusal = (err) => Object.hasOwn(MESSAGES, err?.code ?? '');

/**
 * Why a request failed, in the reader's language where the reason is a known
 * one.
 *
 * @param {{ code?: string, message?: string }|undefined} err
 * @param {string} [fallback] - Translation key for a failure without a reason
 * @returns {string} Plain text
 */
export const errorText = (err, fallback = 'error_unknown_cause') =>
    (isRefusal(err) ? t(MESSAGES[err.code]) : err?.message || t(fallback));
