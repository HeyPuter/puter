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

import { HttpError } from '../../../../core/http/HttpError.js';
import { sanitizeUpstreamMessage } from '../../../util/upstreamErrors.js';

const PROVIDER = 'minimax';

// MiniMax's business codes, from the trailing "(NNNN)" of a v2 error message
// or `base_resp.status_code` of a v1 reply.
// https://platform.minimax.io/docs/api-reference/errorcode
const AUTH_CODES = new Set([1004, 2049]);
const BALANCE_CODES = new Set([1008, 2053, 2056, 2067]);
const RATE_LIMIT_CODES = new Set([1002, 1039, 1041, 1045]);
const MODERATION_CODES = new Set([1026, 1027]);
const MODEL_UNAVAILABLE_CODES = new Set([2022, 2061, 2068, 2069]);
const INVALID_PARAM_CODES = new Set([2013, 2014]);
/** A 2013 about the model itself, which means the catalog has drifted. */
const UNSUPPORTED_MODEL_PATTERN =
    /this model is not supported|incorrect model param/i;

const statusForCode = (code: number, httpStatus: number): number => {
    if (AUTH_CODES.has(code)) return 401;
    if (BALANCE_CODES.has(code)) return 402;
    if (RATE_LIMIT_CODES.has(code)) return 429;
    if (INVALID_PARAM_CODES.has(code)) return 400;
    return httpStatus >= 400 ? httpStatus : 502;
};

export const parseCode = (message: string): number | undefined => {
    const match = message.match(/\((\d{4,5})\)\s*$/);
    return match ? Number.parseInt(match[1], 10) : undefined;
};

/** A request MiniMax refused, shaped for `translateProviderError`. */
export const minimaxError = (
    code: number | undefined,
    message: string,
    status: number,
): Error => {
    // A model MiniMax doesn't serve is Puter's pick, so the catalog has
    // drifted from MiniMax's: our fault, not the caller's, and worth
    // someone's attention.
    if (
        code !== undefined &&
        (MODEL_UNAVAILABLE_CODES.has(code) ||
            (code === 2013 && UNSUPPORTED_MODEL_PATTERN.test(message)))
    ) {
        return new HttpError(
            502,
            'MiniMax does not support the model Puter requested',
            {
                legacyCode: 'upstream_failed',
                alarmSeverity: 'info',
                alarmChannel: 'ai_providers',
                fields: {
                    provider: PROVIDER,
                    upstreamCode: String(code),
                    upstreamMessage: sanitizeUpstreamMessage(message),
                },
            },
        );
    }
    if (code !== undefined && MODERATION_CODES.has(code)) {
        return new HttpError(
            400,
            sanitizeUpstreamMessage(message) ||
                'MiniMax rejected the request under its content policy',
            {
                legacyCode: 'bad_request',
                code: 'moderation_flagged',
                fields: { provider: PROVIDER, upstreamCode: String(code) },
            },
        );
    }
    // MiniMax's auth messages point at its own console; the caller can't act
    // on them.
    const isAuthFailure = code !== undefined && AUTH_CODES.has(code);
    return Object.assign(
        new Error(isAuthFailure ? 'MiniMax rejected the API key' : message),
        {
            status:
                code === undefined
                    ? status >= 400
                        ? status
                        : 502
                    : statusForCode(code, status),
            code: code === undefined ? undefined : String(code),
            provider: PROVIDER,
        },
    );
};
