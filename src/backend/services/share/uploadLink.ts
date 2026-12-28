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

import { contentType as contentTypeFromMime } from 'mime-types';
import path from 'node:path';
import { HttpError } from '../../core/http/HttpError.js';
import type { IConfig } from '../../types.js';
import {
    assertFileLibraryEnabled,
    fileLibraryFor,
} from '../../util/fileLibrary.js';
import { isActiveDocument } from '../../util/inlineContentSecurity.js';
import {
    assertRotate,
    badRequest,
    noAccountFields,
    parseExpiry,
    requiresAccount,
    type LinkInput,
    type LinkRow,
} from './noAccountLink.js';

/**
 * The rules of a link that takes files from people without an account: what its
 * owner may ask for, what a visitor may send, and what becomes of a file's name
 * and type.
 */

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Links that take files one account may have at a time. */
export const MAX_UPLOAD_LINKS = 20;
export const UPLOAD_LINK_LIFETIME_MS = {
    default: 14 * DAY_MS,
    most: 90 * DAY_MS,
};
const MAX_TITLE_LENGTH = 100;

/** What an owner may set on a link, and what it is when they don't. */
const NUMBERS = {
    maxFileSize: { default: GB, most: 5 * GB },
    maxFiles: { default: 100, most: 10_000 },
    maxTotalSize: { default: 10 * GB, most: 100 * GB },
} as const;
/** The same, for the page that asks an owner. */
export const UPLOAD_LINK_LIMITS = {
    lifetimeMs: UPLOAD_LINK_LIFETIME_MS,
    titleLength: MAX_TITLE_LENGTH,
    ...NUMBERS,
};
type LimitName = keyof typeof NUMBERS;
const LIMIT_NAMES = Object.keys(NUMBERS) as LimitName[];

/** Uploads one link may have underway. */
export const MAX_OPEN_UPLOADS = 100;
/** What a visitor sends at a time, and sends again if the connection drops. */
const PART_SIZE = 10 * MB;
/** Each part has an address to sign, so a larger file has larger parts. */
const MAX_PARTS = 100;

const MAX_NAME_BYTES = 255;
/** Kept free in a name for the ending that sets it apart from others. */
const NAME_ENDING_BYTES = 12;
/** A longer extension is taken for part of the name. */
const MAX_EXTENSION_BYTES = 20;
const FALLBACK_NAME = 'file';
/**
 * Opening a file with one of these names starts the app or opens the address
 * written in it, which is not a visitor's to pick.
 */
const LAUNCHING_ENDINGS = ['.app', '.weblink'];
const FALLBACK_TYPE = 'application/octet-stream';

/** What a share call says about a link that takes files, unchecked. */
export type UploadLinkInput = LinkInput & { title?: unknown } & {
    [name in LimitName]?: unknown;
};

/** What a link that takes files is set to. */
export type UploadLinkSettings = {
    title: string | null;
    expiresAt: number;
} & Record<LimitName, number>;

export interface UploadLinkRequest {
    /** What the call names. The rest stays as it is. */
    changes: Partial<UploadLinkSettings>;
    rotate: boolean;
}

/** The row of a link that takes files, as the store hands it out. */
export interface UploadLinkRow extends LinkRow {
    upload: Omit<UploadLinkSettings, 'expiresAt'> & {
        files: number;
        bytes: number;
    };
}

/** Why a folder's upload link doesn't work: people nobody named can see it. */
export type UploadLinkPause =
    | 'publishedSite'
    | 'publicFolder'
    | 'sharedWithAnyone';

/** What a share says about a link that takes files, beyond any other link. */
export type UploadLinkFields = Omit<UploadLinkSettings, 'expiresAt'> & {
    received: { files: number; bytes: number };
    pausedBecause?: UploadLinkPause;
};

/**
 * Control characters, and what shows as nothing or turns the text around it: a
 * name made with them reads as another.
 */
const UNSEEN_CHARACTERS =
    /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

const parseTitle = (value: unknown): string | null => {
    if (value === null) return null;
    if (typeof value !== 'string') throw badRequest('`title` must be a string');
    const title = value
        .replace(/\s+/gu, ' ')
        .replace(UNSEEN_CHARACTERS, '')
        .normalize('NFC')
        .trim();
    if (title.length > MAX_TITLE_LENGTH) {
        throw badRequest(
            `\`title\` must have at most ${MAX_TITLE_LENGTH} characters`,
        );
    }
    return title || null;
};

/**
 * Refuses what only a link that takes files has. Where the owner has none,
 * these names mean nothing and are ignored.
 */
export const assertNoUploadOptions = (
    config: IConfig,
    ownerId: number | undefined,
    input: UploadLinkInput,
): void => {
    if (!fileLibraryFor(config, ownerId).uploadLinks) return;
    for (const name of ['title', ...LIMIT_NAMES] as const) {
        if ((input[name] ?? null) !== null) {
            throw badRequest(
                `\`${name}\` only applies with \`mode: 'upload'\``,
            );
        }
    }
};

/**
 * The link that takes files this call asks for. Only an owner makes one, so
 * `issuerId` has to have them on.
 */
export const parseUploadLinkRequest = (
    config: IConfig,
    issuerId: number,
    input: UploadLinkInput,
    now = Date.now(),
): UploadLinkRequest => {
    if (requiresAccount(input.recipient) !== false) {
        throw new HttpError(
            400,
            'Only a link that needs no account can take files',
            { legacyCode: 'invalid_mode' },
        );
    }
    assertFileLibraryEnabled(config, 'uploadLinks', issuerId);
    assertRotate(input.rotate);
    const changes: UploadLinkRequest['changes'] = {};
    if (input.expiresAt !== undefined) {
        changes.expiresAt = parseExpiry(
            input.expiresAt,
            now,
            UPLOAD_LINK_LIFETIME_MS.most,
            '90 days',
        );
    }
    if (input.title !== undefined) changes.title = parseTitle(input.title);
    for (const name of LIMIT_NAMES) {
        const value = input[name];
        if (value === undefined) continue;
        const { most } = NUMBERS[name];
        if (
            !Number.isSafeInteger(value) ||
            (value as number) < 1 ||
            (value as number) > most
        ) {
            throw badRequest(
                `\`${name}\` must be a whole number from 1 to ${most}`,
            );
        }
        changes[name] = value as number;
    }
    return { changes, rotate: input.rotate === true };
};

/** What a new link has where the call names nothing. */
export const uploadLinkDefaults = (now = Date.now()): UploadLinkSettings => ({
    expiresAt: now + UPLOAD_LINK_LIFETIME_MS.default,
    title: null,
    maxFileSize: NUMBERS.maxFileSize.default,
    maxFiles: NUMBERS.maxFiles.default,
    maxTotalSize: NUMBERS.maxTotalSize.default,
});

/** Whether a link's row is of one that takes files. */
export const isUploadLink = (
    row: object | null | undefined,
): row is UploadLinkRow => Boolean(row && 'upload' in row && row.upload);

/** What a listing says about a link that takes files. */
export const uploadLinkFields = (
    config: IConfig,
    row: UploadLinkRow,
    withUrl: boolean,
    pausedBecause?: UploadLinkPause,
) => {
    const { files, bytes, ...settings } = row.upload;
    return {
        ...noAccountFields(config, row, withUrl),
        uploads: {
            ...settings,
            received: { files, bytes },
            ...(pausedBecause ? { pausedBecause } : {}),
        } satisfies UploadLinkFields,
    };
};

const cutToBytes = (text: string, bytes: number): string => {
    let cut = '';
    let used = 0;
    for (const character of text) {
        used += Buffer.byteLength(character);
        if (used > bytes) break;
        cut += character;
    }
    return cut;
};

const splitName = (name: string): [stem: string, extension: string] => {
    const extension = path.posix.extname(name);
    return Buffer.byteLength(extension) > MAX_EXTENSION_BYTES
        ? [name, '']
        : [name.slice(0, name.length - extension.length), extension];
};

/** `name` with `ending` before its extension. */
export const nameWithEnding = (name: string, ending: string): string => {
    const [stem, extension] = splitName(name);
    return `${stem}${ending}${extension}`;
};

/** As the desktop tells, in any case. */
const launches = (name: string): boolean =>
    LAUNCHING_ENDINGS.some((ending) => name.toLowerCase().endsWith(ending));

/** The name a visitor gave a file, as it may be stored. */
export const storedFileName = (given: string): string => {
    const cleaned = given
        // Far past any name, so what follows works on a bounded text.
        .slice(-4 * MAX_NAME_BYTES)
        .split(/[/\\]/)
        .at(-1)!
        .replace(UNSEEN_CHARACTERS, '')
        .normalize('NFC')
        .replace(/\s+/gu, ' ')
        // A leading dot hides the file; a trailing one or a space is lost on
        // some systems.
        .replace(/^[. ]+|[. ]+$/g, '');
    const [stem, extension] = splitName(cleaned);
    const shortened = (ending: string) => {
        const room =
            MAX_NAME_BYTES - NAME_ENDING_BYTES - Buffer.byteLength(ending);
        return `${cutToBytes(stem, room).trimEnd()}${ending}`;
    };
    const name = shortened(extension);
    // Last, as cutting a name can leave it with another ending.
    return launches(name)
        ? shortened(`${extension}.txt`)
        : name || FALLBACK_NAME;
};

/** From the name alone. What a browser would run is stored as plain bytes. */
export const storedFileType = (name: string): string => {
    const type = contentTypeFromMime(name) || FALLBACK_TYPE;
    return isActiveDocument(type) ? FALLBACK_TYPE : type;
};

/** What a visitor says about a file they are about to send. */
export const parseUpload = (input: unknown): { name: string; size: number } => {
    const { name, size } = (input ?? {}) as { name?: unknown; size?: unknown };
    if (typeof name !== 'string') throw badRequest('`name` must be a string');
    if (!Number.isSafeInteger(size)) {
        throw badRequest('`size` must be a number of bytes');
    }
    if ((size as number) < 1) throw badRequest('An empty file cannot be sent');
    return { name: storedFileName(name), size: size as number };
};

/**
 * Whole mebibytes in every part but the last. The object store of a development
 * server takes 11 MiB in one request, so a file over 1,100 MiB needs another.
 */
export const uploadPartSize = (size: number): number =>
    Math.max(PART_SIZE, Math.ceil(size / MAX_PARTS / MB) * MB);

/** How long a visitor has to send `size` bytes: 15 minutes, up to an hour. */
export const uploadSeconds = (size: number): number =>
    Math.min(60 * 60, 15 * 60 + Math.ceil(size / MB));
