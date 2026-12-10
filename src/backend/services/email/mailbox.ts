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

import type { Readable } from 'node:stream';
import { Context, runInDerivedContext } from '../../core/context.js';
import type { FSService } from '../fs/FSService.js';
import { resolveHomeRegion } from '../fs/homeRegion.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import type { FSEntryStore } from '../../stores/fs/FSEntryStore.js';
import type { UserRow, UserStore } from '../../stores/user/UserStore.js';
import { isTemporaryAccount } from '../../util/userDetails.js';
import * as uuid from 'uuid';
import { lineEndingOf, stripHeaderFields } from './rawMessage.js';

/**
 * The user mailbox, shared by everything that fills one: external ingress,
 * user-to-user sends and transactional sends.
 *
 * `<username>@<puter domain>` names an account, and that account's mail lives
 * under `/<username>/.mail` as `message/rfc822` objects - one folder per UTC
 * day, each object named `<uuidv7>--<base64url(subject)>` so a listing can sort
 * by time and show the subject without opening anything. The SDK's mailbox
 * reader is written against this layout, so it is defined once here.
 */

export const PUTER_EMAIL_DOMAINS = [
    'puter.email',
    'puterstaging.email',
] as const;

export const MAIL_CONTENT_TYPE = 'message/rfc822';

/** Ceiling on one stored message, inbound or outbound. */
export const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;

/**
 * A refusal reason as one short line of printable ASCII, since an SMTP reply
 * quotes it; `Message refused` when nothing usable is left.
 */
export const refusalReasonText = (reason: string | null | undefined): string =>
    (reason ?? '')
        .replace(/[^\x20-\x7e]+/g, ' ')
        .trim()
        .slice(0, 200) || 'Message refused';

export type MailFolder = 'objects' | 'sent' | 'outbox';

/**
 * Written by the platform alone, through {@link stampSenderAuth}: every copy a
 * sender supplied is removed before a message is stored, so one on a stored
 * message was put there by us. `<result>; from=<domains>;
 * signed-by=<domains|none>`, plus `; via=local` on mail the platform filed
 * itself without the ingress.
 */
export const SENDER_AUTH_HEADER = 'X-Puter-Sender-Auth';

export type SenderAuthResult = 'pass' | 'fail' | 'temperror';

export interface SenderAuthOutcome {
    /** `temperror`: the check could not finish, which is not a failure. */
    result: SenderAuthResult;
    /** The deployment's own domains the From header names. */
    fromDomains: string[];
    /** Every DKIM signing domain on the message, verified or not. */
    signingDomains: string[];
}

/**
 * Where a sender check was made: on mail arriving from outside, or on mail the
 * platform files itself.
 */
export type SenderAuthSource = 'ingress' | 'local';

const SENDER_AUTH_RESULTS = new Set<string>(['pass', 'fail', 'temperror']);
const DNS_NAME =
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const MAX_HEADER_DOMAINS = 10;

/**
 * The header line recording `outcome`, or null for an unknown result. Anything
 * that is not a plain DNS name is left out, so no listener can fold a header of
 * its own into the stored message.
 */
const senderAuthHeaderLine = (
    outcome: SenderAuthOutcome,
    eol: string,
    source: SenderAuthSource,
): string | null => {
    if (!SENDER_AUTH_RESULTS.has(outcome.result)) return null;
    const names = (list: readonly string[]) => {
        const kept = [
            ...new Set(
                list
                    .map((name) => String(name).toLowerCase())
                    .filter(
                        (name) => name.length <= 253 && DNS_NAME.test(name),
                    ),
            ),
        ].slice(0, MAX_HEADER_DOMAINS);
        return kept.length > 0 ? kept.join(',') : 'none';
    };
    const via = source === 'local' ? '; via=local' : '';
    return `${SENDER_AUTH_HEADER}: ${outcome.result}; from=${names(outcome.fromDomains)}; signed-by=${names(outcome.signingDomains)}${via}${eol}`;
};

/**
 * `head` without the lines before its first field that start with a space or
 * tab. Nothing precedes them, but put after a header they would continue it.
 */
const withoutLeadingFolds = (head: Buffer): Buffer => {
    let at = 0;
    while (head[at] === 0x20 || head[at] === 0x09) {
        const lf = head.indexOf(0x0a, at);
        at = lf === -1 ? head.length : lf + 1;
    }
    return at === 0 ? head : head.subarray(at);
};

/**
 * `head` with every copy of {@link SENDER_AUTH_HEADER} removed and, given an
 * outcome, ours put first in the block's own line ending. Every path that files
 * mail into a mailbox stamps it here. Returns `head` itself when nothing
 * changed.
 */
export function stampSenderAuth(
    head: Buffer,
    outcome: SenderAuthOutcome | null,
    source: SenderAuthSource = 'ingress',
): Buffer {
    const stripped = stripHeaderFields(head, [SENDER_AUTH_HEADER]);
    const line = outcome
        ? senderAuthHeaderLine(outcome, lineEndingOf(head), source)
        : null;
    return line
        ? Buffer.concat([
              Buffer.from(line, 'latin1'),
              withoutLeadingFolds(stripped),
          ])
        : stripped;
}

const SUBJECT_NAME_CHARS = 80;

export const isPuterEmailAddress = (address: string): boolean =>
    (PUTER_EMAIL_DOMAINS as readonly string[]).includes(
        address.split('@')[1]?.toLowerCase() ?? '',
    );

/** The username a Puter address names. The domain is not checked here. */
export const puterEmailUsername = (address: string): string =>
    address.split('@')[0];

/**
 * Every address that resolves to `username`, lowercased: callers compare these
 * against addresses parsed out of headers, which are lowercased too, and a
 * username stored with capitals would otherwise match nothing.
 */
export const puterEmailAddressesOf = (username: string): string[] =>
    PUTER_EMAIL_DOMAINS.map((domain) => `${username.toLowerCase()}@${domain}`);

/** {@link isTemporaryAccount}, with an empty password or email as missing. */
export const isTempUser = (user: { password?: unknown; email?: unknown }) =>
    isTemporaryAccount(user, { blankIsMissing: true });

export const mailboxPath = (username: string): string => `/${username}/.mail`;

export const mailFolderPath = (
    username: string,
    folder: MailFolder,
    day: string,
): string => `${mailboxPath(username)}/${folder}/${day}`;

/** `YYYY-MM-DD` in UTC: the day folder a message is filed under. */
export const mailDay = (date: Date = new Date()): string =>
    date.toISOString().slice(0, 10);

/** Object name for one message; only the start of the subject survives. */
export const mailObjectName = (subject: unknown): string => {
    const text = typeof subject === 'string' ? subject : '';
    const encoded = Buffer.from(
        text.slice(0, SUBJECT_NAME_CHARS),
        'utf8',
    ).toString('base64url');
    return `${uuid.v7()}--${encoded}`;
};

/**
 * The account behind a Puter address, or null when nothing can receive there:
 * no such user, or a temp account (unverified and free to mint, so it has no
 * mailbox in either direction). Callers report both as one thing, so mailing an
 * address never tells one user which accounts are temp.
 */
export async function findMailboxOwner(
    users: UserStore,
    address: string,
): Promise<UserRow | null> {
    const user = await users.getByUsername(puterEmailUsername(address));
    return user && !isTempUser(user) ? user : null;
}

/** Whether the account has set its mailbox up: `~/.mail` exists. */
export async function hasMailbox(
    fsEntries: FSEntryStore,
    owner: UserRow,
): Promise<boolean> {
    const entry = await fsEntries.getEntryByPath(mailboxPath(owner.username));
    return entry?.isDir === true;
}

export interface InboxMessage {
    /** Header subject, for the object name. */
    subject?: unknown;
    content: Buffer | Readable;
    /** Exact byte count; storage needs it before the first byte. */
    size: number;
    /** Defaults to today. */
    day?: string;
    /** Defaults to a fresh name from `subject`. */
    name?: string;
}

/**
 * Runs a mailbox write as a delivery to the owner rather than a write by
 * whoever's request it is in, so filing is never the holder's own change
 * (`self`), even for mail the owner sent to itself.
 */
const asDelivery = <T>(file: () => Promise<T>): Promise<T> =>
    runInDerivedContext(() => {
        Context.set('platformWrite', true);
        return file();
    });

/**
 * File one message in the owner's inbox. Written into the owner's home region
 * rather than wherever the request landed, so the mailbox reads locally.
 */
export async function storeInboxMessage(
    fs: FSService,
    owner: UserRow,
    message: InboxMessage,
): Promise<FSEntry> {
    const day = message.day ?? mailDay();
    const name = message.name ?? mailObjectName(message.subject);
    const { fsEntry } = await asDelivery(() =>
        fs.write(
            owner.id,
            {
                fileMetadata: {
                    path: `${mailFolderPath(owner.username, 'objects', day)}/${name}`,
                    size: message.size,
                    contentType: MAIL_CONTENT_TYPE,
                    createMissingParents: true,
                    overwrite: false,
                    dedupeName: false,
                },
                fileContent: message.content,
            },
            undefined,
            undefined,
            resolveHomeRegion(owner),
        ),
    );
    return fsEntry;
}

/**
 * File an already-stored message in the owner's inbox by copying it, so the
 * bytes are never read back. `copy` has no `createMissingParents`, so the day
 * folder is made first; `mkdir` is idempotent.
 */
export async function copyIntoInbox(
    fs: FSService,
    owner: UserRow,
    message: { source: FSEntry; name: string; day?: string },
): Promise<FSEntry> {
    return asDelivery(async () => {
        const parent = await fs.mkdir(owner.id, {
            path: mailFolderPath(
                owner.username,
                'objects',
                message.day ?? mailDay(),
            ),
            createMissingParents: true,
        });
        return await fs.copy(owner.id, {
            source: message.source,
            destinationParent: parent,
            newName: message.name,
        });
    });
}
