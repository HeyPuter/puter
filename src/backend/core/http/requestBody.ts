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

import type { Request } from 'express';
import { HttpError } from './HttpError';

/** Whether `value` is an object with fields: not null, and not an array. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** `value` when it is a plain object, else an empty record. */
export const asRecord = (value: unknown): Record<string, unknown> =>
    isRecord(value) ? value : {};

/** `Number(value)`, but NaN for an object or array: converting one can throw. */
export const asNumber = (value: unknown): number =>
    value !== null && typeof value === 'object' ? NaN : Number(value);

/** The parsed body as a plain object; 400 when it is missing or not one. */
export const bodyRecord = (req: Request): Record<string, unknown> => {
    const body = req.body;
    if (!isRecord(body)) {
        throw new HttpError(400, 'body must be an object', {
            legacyCode: 'bad_request',
        });
    }
    return body;
};
