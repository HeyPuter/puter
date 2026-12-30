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

import { makeActor, type Actor } from '../../core/actor.js';
import { HttpError, isHttpError } from '../../core/http/HttpError.js';
import type { ImagePreview } from '../../core/previews.js';
import { readTeamPublicAccess } from '../../core/teamPolicy.js';
import type { FSEntry } from '../../stores/fs/FSEntry.js';
import { BoundedTtlMap } from '../../util/boundedTtlMap.js';
import { fileLibraryFor, fileLibrarySwitches } from '../../util/fileLibrary.js';
import { isTrashedPath } from '../../util/hostedAppBacking.js';
import { unsealCursor } from '../../util/pagination.js';
import {
    parsePublicLinkToken,
    publicLinkMacValid,
} from '../../util/publicLinkToken.js';
import { actorHasSubscription } from '../metering/enforcement.js';
import { PuterService } from '../types.js';
import { linkExpired } from './noAccountLink.js';

/**
 * How long an opened link, or an item found under one, is served before
 * everything about it is re-read.
 */
const OPEN_LINK_TTL_MS = 5_000;
const OPEN_LINK_MAX_ENTRIES = 5_000;

const ITEM_UID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** A link that opened: what it shares, and whose it is. */
export interface OpenLink {
    root: FSEntry;
    /** Pays for what the link serves. */
    owner: Actor;
    /** Epoch ms, or null for never. */
    expiresAt: number | null;
}

interface HeldLink extends OpenLink {
    nonce: string;
}

type LinkToken = NonNullable<ReturnType<typeof parsePublicLinkToken>>;

/**
 * The one answer to every link or item that can't be opened, whatever the
 * reason.
 */
export const linkNotFound = (): HttpError =>
    new HttpError(404, 'This link does not exist or no longer works', {
        legacyCode: 'link_not_found',
    });

export const isLinkNotFound = (err: unknown): boolean =>
    isHttpError(err) && err.legacyCode === 'link_not_found';

export const isLinkUnchecked = (err: unknown): boolean =>
    isHttpError(err) && err.legacyCode === 'link_unavailable';

/** Not `linkNotFound`: a check that failed doesn't say the link has ended. */
const linkUnchecked = (cause?: unknown): HttpError =>
    new HttpError(503, 'This link could not be checked. Please try again.', {
        legacyCode: 'link_unavailable',
        cause,
    });

export const inAppData = (path: string): boolean =>
    /^\/[^/]+\/AppData(\/|$)/i.test(path);

/**
 * Whether a link never shows this entry, though it sits under what is shared: a
 * shortcut leads elsewhere, and Trash and AppData are not what someone means by
 * sharing the folder above them.
 */
export const isHidden = (entry: FSEntry, root: FSEntry): boolean =>
    entry.isShortcut ||
    entry.isSymlink ||
    isTrashedPath(entry.path) ||
    (inAppData(entry.path) && !inAppData(root.path));

/**
 * Opens links that need no account. Nobody is signed in here, so no ACL stands
 * behind a read: the token and the checks below are the whole of the access.
 */
export class PublicLinkService extends PuterService {
    readonly #held = new BoundedTtlMap<string, HeldLink>({
        maxEntries: OPEN_LINK_MAX_ENTRIES,
        ttlMs: OPEN_LINK_TTL_MS,
    });
    /** Reads underway, so a page of previews asks once. */
    readonly #reading = new Map<string, Promise<HeldLink | null>>();
    /** Moves with every change to any link, so a read it overtook isn't kept. */
    #changes = 0;
    /** Items found, by the uid shared and their own: `<root>/<item>`. */
    readonly #items = new BoundedTtlMap<string, FSEntry>({
        maxEntries: OPEN_LINK_MAX_ENTRIES,
        ttlMs: OPEN_LINK_TTL_MS,
    });
    /** Lookups underway: one that a change overtook isn't kept. */
    readonly #finding = new Set<{ ownerId: number; overtaken: boolean }>();

    override onServerStart(): void {
        if (!fileLibrarySwitches(this.config).publicLinks) return;
        const { event } = this.clients;
        // Heard by the process that made the change and by one in each other
        // cluster; every process holds links.
        event.on('outer.share.linksRevoked', (_key, data) => {
            event.emit(
                'pubsub.share.linksRevoked',
                { uuids: data?.uuids ?? [] },
                {},
            );
        });
        event.on('pubsub.share.linksRevoked', (_key, data) => {
            this.#changes++;
            this.#reading.clear();
            const uuids = new Set(data?.uuids);
            this.#held.deleteWhere((link) => uuids.has(link.root.uuid));
        });
        // One each per call, though all that is in a folder goes with it.
        event.on('fs.move.node', (_key, { node, fromUserId }) =>
            this.#forgetItems(fromUserId ?? node.userId),
        );
        event.on('fs.remove.root', (_key, { entry }) =>
            this.#forgetItems(entry.userId),
        );
    }

    #forgetItems(ownerId: number): void {
        for (const lookup of this.#finding) {
            if (lookup.ownerId === ownerId) lookup.overtaken = true;
        }
        this.#items.deleteWhere((entry) => entry.userId === ownerId);
    }

    /** What `token` opens, or `linkNotFound`. */
    async open(token: unknown): Promise<OpenLink> {
        const parsed = fileLibrarySwitches(this.config).publicLinks
            ? parsePublicLinkToken(token)
            : null;
        if (!parsed) throw linkNotFound();
        const link =
            this.#held.get(parsed.shareUid) ?? (await this.#read(parsed));
        if (
            !link ||
            !fileLibraryFor(this.config, link.root.userId).publicLinks ||
            linkExpired({ expires_at: link.expiresAt }) ||
            !publicLinkMacValid(this.config, parsed, link.nonce)
        ) {
            throw linkNotFound();
        }
        return link;
    }

    /**
     * What a link's row shares and whose it is, as the primary has them, or
     * null unless its owner may still hand it to people without an account.
     * Throws when that can't be told.
     */
    async sharedItem(row: {
        entry_uuid: string;
        issuer_user_id: number;
    }): Promise<Pick<OpenLink, 'root' | 'owner'> | null> {
        const issuerId = Number(row.issuer_user_id);
        const [root, owner, teamAllows] = await Promise.all([
            this.#entry(row.entry_uuid),
            this.#payingOwner(issuerId),
            this.#teamAllows(issuerId),
        ]);
        if (
            !root ||
            !owner ||
            !teamAllows ||
            root.userId !== issuerId ||
            isHidden(root, root)
        ) {
            return null;
        }
        return { root, owner };
    }

    /** The entry `uid` names, if it is what `link` shares or sits under it. */
    async item(link: OpenLink, uid: unknown): Promise<FSEntry> {
        if (uid === link.root.uuid) return link.root;
        if (typeof uid !== 'string' || !ITEM_UID.test(uid)) {
            throw linkNotFound();
        }
        const key = `${link.root.uuid}/${uid}`;
        const held = this.#items.get(key);
        if (held) return held;
        const lookup = { ownerId: link.root.userId, overtaken: false };
        this.#finding.add(lookup);
        try {
            const entry = await this.#findUnder(link, uid);
            if (!lookup.overtaken) this.#items.set(key, entry);
            return entry;
        } finally {
            this.#finding.delete(lookup);
        }
    }

    async #findUnder(link: OpenLink, uid: string): Promise<FSEntry> {
        // By the live chain of parents: a path can lag a move, and a sibling
        // can share its prefix.
        const [entry, ancestors] = await Promise.all([
            this.#entry(uid),
            this.stores.fsEntry.getAncestorUuidsFromPrimary(uid),
        ]);
        if (
            !entry ||
            entry.userId !== link.root.userId ||
            !ancestors.complete ||
            !ancestors.uuids.includes(link.root.uuid) ||
            isHidden(entry, link.root)
        ) {
            throw linkNotFound();
        }
        return entry;
    }

    /** One page of `folder`, which the caller got from `item`. */
    async list(
        link: OpenLink,
        folder: FSEntry,
        page: { limit?: number; cursor?: string },
    ): Promise<{ items: FSEntry[]; cursor?: string }> {
        if (!folder.isDir) throw linkNotFound();
        // Elsewhere a cursor in the clear still reads; nobody here is signed
        // in, so only one this server handed out does.
        const secret = this.config.jwt_secret_v2;
        if (page.cursor && secret && !unsealCursor(page.cursor, secret)) {
            throw new HttpError(400, 'invalid cursor', {
                legacyCode: 'bad_request',
            });
        }
        const { entries, cursor } = await this.services.fs.listDirectoryPage(
            folder.uuid,
            page,
        );
        return {
            items: entries.filter((entry) => !isHidden(entry, link.root)),
            ...(cursor ? { cursor } : {}),
        };
    }

    /** A file's bytes. The caller checked the entry through `item`. */
    async content(entry: FSEntry, range?: string) {
        return this.#orNotFound(() =>
            this.services.fs.readContent(entry, { range, announce: true }),
        );
    }

    /** A file's preview. One still waiting to be drawn answers 503. */
    async preview(entry: FSEntry): Promise<ImagePreview> {
        const preview = entry.isDir
            ? null
            : await this.#orNotFound(async () =>
                  this.services.previews?.getPreview(entry),
              );
        if (!preview) throw linkNotFound();
        return preview;
    }

    // -- Internals ----------------------------------------------------

    /** A file that turns out missing reads like a link that is. */
    async #orNotFound<T>(read: () => Promise<T>): Promise<T> {
        try {
            return await read();
        } catch (err) {
            if (
                isHttpError(err) &&
                (err.statusCode === 404 || err.statusCode === 400)
            ) {
                throw linkNotFound();
            }
            throw err;
        }
    }

    async #read(token: LinkToken): Promise<HeldLink | null> {
        const key = `${token.shareUid}.${token.mac}`;
        const underway = this.#reading.get(key);
        if (underway) return underway;

        const changes = this.#changes;
        const reading = this.#readFromPrimary(token);
        this.#reading.set(key, reading);
        try {
            const link = await reading;
            if (link && changes === this.#changes) {
                this.#held.set(token.shareUid, link);
            }
            return link;
        } finally {
            if (this.#reading.get(key) === reading) this.#reading.delete(key);
        }
    }

    /** The link as it stands, or null unless every condition for it holds. */
    async #readFromPrimary(token: LinkToken): Promise<HeldLink | null> {
        const row = await this.stores.share.getNoAccountLink(token.shareUid);
        // The token first, so a wrong one costs one read.
        if (
            !row ||
            !publicLinkMacValid(this.config, token, row.link_nonce) ||
            linkExpired(row)
        ) {
            return null;
        }
        const shared = await this.sharedItem(row);
        return (
            shared && {
                ...shared,
                expiresAt: row.expires_at ?? null,
                nonce: row.link_nonce,
            }
        );
    }

    /** The owner, unless suspended, gone, or on a plan without link sharing. */
    async #payingOwner(userId: number): Promise<Actor | null> {
        const user = await this.stores.user.getById(userId, { force: true });
        if (!user || user.suspended) return null;
        const actor = makeActor({ user });
        const covered = await actorHasSubscription(
            this.services.metering,
            actor,
            true,
            this.config,
        );
        if (covered) return actor;
        // A plan that could not be looked up reads as the free one.
        const { provisional } =
            await this.services.metering.getActorSubscriptionStatus(actor);
        if (provisional) throw linkUnchecked();
        return null;
    }

    async #teamAllows(userId: number): Promise<boolean> {
        try {
            return await readTeamPublicAccess(userId, this.stores);
        } catch (err) {
            throw linkUnchecked(err);
        }
    }

    async #entry(uuid: string): Promise<FSEntry | null> {
        const entry = await this.stores.fsEntry.getEntryByUuidFromPrimary(uuid);
        // Only the cached read fills in a path the row never had.
        return entry && !entry.path
            ? this.stores.fsEntry.getEntryByUuid(uuid)
            : entry;
    }
}
