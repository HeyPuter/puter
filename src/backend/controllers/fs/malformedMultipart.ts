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

import { HttpError } from '../../core/http/HttpError.js';

/**
 * The 400 for a multipart body the parser refused; an `HttpError` passes
 * through.
 */
export const malformedMultipart = (err: unknown): HttpError =>
    err instanceof HttpError
        ? err
        : new HttpError(
              400,
              `Malformed multipart body${err instanceof Error ? `: ${err.message}` : ''}`,
              { legacyCode: 'bad_request' },
          );
