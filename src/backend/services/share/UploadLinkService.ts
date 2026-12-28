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

import { randomBytes, randomUUID } from 'node:crypto';
import type { Actor } from '../../core/actor.js';
import { HttpError, isHttpError } from '../../core/http/HttpError.js';
import type { FSEntry, PendingUploadSession } from '../../stores/fs/FSEntry.js';
import type { LinkUpload } from '../../stores/share/LinkUploadStore.js';
import { runWithConcurrencyLimit } from '../../util/concurrency.js';
import { fileLibraryFor, fileLibrarySwitches } from '../../util/fileLibrary.js';
import {
    parsePublicLinkToken,
    publicLinkMacValid,
} from '../../util/publicLinkToken.js';
import {
    UPLOAD_LINK_METADATA_KEY,
    type StoredUpload,
} from '../fs/FSService.js';
import { STORAGE_OP_COSTS, STORAGE_OP_USAGE_TYPES } from '../metering/costs.js';
import { actorCanUseStorage } from '../metering/enforcement.js';
import { PuterService } from '../types.js';
import { linkExpired } from './noAccountLink.js';
import {
    inAppData,
    isHidden,
    isLinkNotFound,
    linkNotFound,
} from './PublicLinkService.js';
import {
    MAX_OPEN_UPLOADS,
    nameWithEnding,
    parseUpload,
    storedFileType,
    uploadPartSize,
    uploadSeconds,
    type UploadLinkPause,
} from './uploadLink.js';

const DROP_TASK = 'share.dropUpload';
/** How long after an upload's time is up what it left is dropped. */
const DROP_GRACE_MS = 10 * 60_000;
/** Numbered names tried before a random one. */
const NUMBERED_NAMES = 10;
/** Uploads of a link that gets a new address, ended side by side. */
const ENDED_AT_ONCE = 10;

/** What the task that settles an upload is given. */
interface LeftUpload extends StoredUpload {
    uploadId: string;
}

type StoredLink = NonNullable<
    Awaited<ReturnType<UploadLinkService['stores']['share']['getUploadLink']>>
>;

/** A link that takes files right now. */
export interface OpenUploadLink {
    uid: string;
    /** Of its row in `share`. */
    shareId: number;
    nonce: string;
    folder: FSEntry;
    /** Whose folder it is, and who pays for what arrives. */
    owner: Actor;
    expiresAt: number;
    title: string | null;
    maxFileSize: number;
    maxFiles: number;
    maxTotalSize: number;
    files: number;
    bytes: number;
}

export interface StartedUpload {
    uploadId: string;
    /** Bytes in every part but the last. */
    partSize: number;
    parts: { partNumber: number; url: string }[];
    expiresAt: number;
}

/** One answer for a link that is full and an owner who is out of room. */
const linkFull = (): HttpError =>
    new HttpError(409, "This link can't take more files", {
        legacyCode: 'upload_link_full',
    });

const uploadFailed = (cause?: unknown): HttpError =>
    new HttpError(409, 'This upload could not be finished', {
        legacyCode: 'upload_failed',
        cause,
    });

const uploadExpired = (): HttpError =>
    new HttpError(400, 'Upload session expired', {
        legacyCode: 'session_required',
    });

const beingFinished = (): HttpError =>
    new HttpError(409, 'This upload is being finished', {
        legacyCode: 'conflict',
    });

const tooManyUploads = (): HttpError =>
    new HttpError(429, 'Too many uploads in progress', {
        legacyCode: 'too_many_requests',
    });

const uploadNotFound = (): HttpError =>
    new HttpError(404, 'Upload was not found', { legacyCode: 'not_found' });

/** Why no link can be made for a folder that people nobody named can see. */
const WHY_PAUSED: Record<UploadLinkPause | 'unknown', string> = {
    publishedSite:
        'This folder is part of a published site, so a link cannot take files for it',
    publicFolder:
        'This folder is in your Public folder, so a link cannot take files for it',
    sharedWithAnyone:
        'Anyone with a link can open this folder, so a link cannot take files for it',
    unknown: 'A link cannot take files for this folder now',
};

/** Whether files from strangers may go here at all, whoever can see it. */
const isUploadFolder = (entry: FSEntry): boolean =>
    Boolean(entry.isDir) &&
    // A home folder: its children are the account's own places.
    entry.parentUid !== null &&
    // An app trusts what it finds there.
    !inAppData(entry.path);

/**
 * Takes files through links that need no account. Nobody is signed in here: the
 * token and the checks below are the whole of the access, and none of the
 * answers say what is in the folder.
 */
export class UploadLinkService extends PuterService {
    override onServerStart(): void {
        if (!fileLibrarySwitches(this.config).uploadLinks) return;
        this.services.backgroundTasks.register(DROP_TASK, {
            run: (payload) => this.#settleLeft(payload as LeftUpload),
        });
    }

    /** The link `token` opens, as the primary has it, or `linkNotFound`. */
    async open(token: unknown): Promise<OpenUploadLink> {
        return this.#opened(await this.#rowOf(token));
    }

    /** The row of the link `token` was made for, if it hasn't ended. */
    async #rowOf(token: unknown): Promise<StoredLink> {
        const parsed = fileLibrarySwitches(this.config).uploadLinks
            ? parsePublicLinkToken(token)
            : null;
        const row =
            parsed && (await this.stores.share.getUploadLink(parsed.shareUid));
        // The token first, so a wrong one costs one read.
        if (
            !row ||
            !publicLinkMacValid(this.config, parsed, row.link_nonce) ||
            linkExpired(row) ||
            !fileLibraryFor(this.config, Number(row.issuer_user_id)).uploadLinks
        ) {
            throw linkNotFound();
        }
        return row;
    }

    /** The link of this row, if its folder and owner still allow it. */
    async #opened(row: StoredLink): Promise<OpenUploadLink> {
        const [shared, exposure] = await Promise.all([
            this.services.publicLink.sharedItem(row),
            this.#exposure([
                { uuid: row.entry_uuid, userId: Number(row.issuer_user_id) },
            ]),
        ]);
        if (
            !shared ||
            !isUploadFolder(shared.root) ||
            exposure.get(shared.root.uuid) !== null
        ) {
            throw linkNotFound();
        }
        return {
            uid: row.uid,
            shareId: Number(row.id),
            nonce: row.link_nonce,
            folder: shared.root,
            owner: shared.owner,
            expiresAt: row.expires_at,
            ...row.upload,
            maxFileSize: Math.min(
                row.upload.maxFileSize,
                row.upload.maxTotalSize,
            ),
        };
    }

    /** Refuses a link that would never take a file. */
    async assertMayTakeFiles(folder: FSEntry): Promise<void> {
        if (!isUploadFolder(folder) || isHidden(folder, folder)) {
            throw new HttpError(400, 'A link cannot take files for this item', {
                legacyCode: 'cannot_share_item',
            });
        }
        const why = (await this.#exposure([folder])).get(folder.uuid);
        if (!why) return;
        throw new HttpError(409, WHY_PAUSED[why], {
            legacyCode: 'folder_is_public',
        });
    }

    /** Which of these folders of one owner take no uploads now, and why. */
    async pausedBecause(
        folders: FSEntry[],
    ): Promise<Map<string, UploadLinkPause>> {
        const paused = new Map<string, UploadLinkPause>();
        for (const [uuid, why] of await this.#exposure(folders)) {
            if (why && why !== 'unknown') paused.set(uuid, why);
        }
        return paused;
    }

    /** Signs the addresses a visitor sends the parts of one file to. */
    async start(token: unknown, input: unknown): Promise<StartedUpload> {
        const { name, size } = parseUpload(input);
        const row = await this.#rowOf(token);
        const [link, held] = await Promise.all([
            this.#opened(row),
            this.stores.linkUpload.held(Number(row.id)),
        ]);
        if (size > link.maxFileSize) {
            throw new HttpError(
                413,
                'This file is larger than the link takes',
                {
                    legacyCode: 'file_too_large',
                    fields: { maxFileSize: link.maxFileSize },
                },
            );
        }
        if (
            link.files + held.files >= link.maxFiles ||
            link.bytes + held.bytes + size > link.maxTotalSize
        ) {
            throw linkFull();
        }
        if (held.files >= MAX_OPEN_UPLOADS) throw tooManyUploads();
        // Asks nobody to refill the owner's credit: nothing has arrived yet.
        if (
            !(await actorCanUseStorage(
                this.services.metering,
                link.owner,
                this.config,
            ))
        ) {
            throw linkFull();
        }
        const upload = await this.#sign(link, name, size);
        return {
            uploadId: upload.sessionId,
            partSize: upload.multipartPartSize!,
            parts: upload.multipartPartUrls ?? [],
            expiresAt: upload.expiresAt,
        };
    }

    /**
     * Puts a file whose parts have arrived in the folder, or drops it. Null
     * when an earlier request did that already.
     */
    async complete(
        token: unknown,
        id: unknown,
        parts: unknown,
    ): Promise<FSEntry | null> {
        const session = await this.#session(token, id);
        if (session.status === 'completed') return null;
        if (session.status !== 'pending') return this.#assertArrived(session);
        if (session.expiresAt < Date.now()) {
            return this.#refuse(session, uploadExpired());
        }
        const { sessionId: uploadId, size, userId } = session;
        const { uid: linkUid, name } = session.uploadLink!;

        // Until the claim, an error other than a refusal changes nothing, and
        // the visitor can try again.
        let link: OpenUploadLink;
        try {
            link = await this.open(token);
        } catch (err) {
            if (!isLinkNotFound(err)) throw err;
            // A new address has ended it already.
            await this.#discard(session);
            return this.#assertArrived(session, err);
        }
        const paths = await this.#pathsFor(link.folder, name);
        const { shareId, nonce, title } = link;
        const claimed = { shareId, size, claim: randomUUID() };
        if (!(await this.#claim(uploadId, nonce, claimed))) {
            return this.#refuse(session, linkFull());
        }

        try {
            const { fsEntry } = await this.services.fs.completeUrlWrite(
                userId,
                { uploadId, parts: parts as never },
                {
                    session,
                    paths,
                    metadata: {
                        [UPLOAD_LINK_METADATA_KEY]: {
                            uid: linkUid,
                            title,
                            receivedAt: new Date().toISOString(),
                        },
                    },
                },
            );
            // Not waited for: whatever stays is the task's.
            void this.#quietly('upload not settled yet', async () => {
                await this.stores.linkUpload.settle(uploadId);
                await this.services.backgroundTasks.cancel(DROP_TASK, uploadId);
            });
            this.#bill(link.owner, session);
            return fsEntry;
        } catch (err) {
            let placed: FSEntry | null = null;
            await this.#quietly('upload left to its task', async () => {
                placed = await this.#undo(
                    { uploadId, ...(session as StoredUpload) },
                    claimed,
                );
            });
            if (placed) {
                this.#bill(link.owner, session);
                return placed;
            }
            // The refusals of a signed upload name what is in the folder.
            if (!isHttpError(err) || err.statusCode === 400) throw err;
            throw uploadFailed(err);
        }
    }

    /** Ends an upload that its visitor gave up. */
    async abort(token: unknown, uploadId: unknown): Promise<void> {
        const session = await this.#session(token, uploadId);
        if (session.status === 'completed') return;
        if (await this.#discard(session)) return;
        if ((await this.#fateOf(session)) === 'claimed') throw beingFinished();
    }

    /** The uploads begun through a link that nobody is finishing yet. */
    openUploads(shareId: number): Promise<string[]> {
        return this.stores.linkUpload.openIds(shareId);
    }

    /**
     * Ends these uploads, so that they hold neither places in their link nor
     * the owner's storage. One that is being finished by now goes on, and
     * whatever fails is left to its task.
     */
    async endUploads(uploadIds: string[]): Promise<void> {
        await this.#quietly('uploads left to their tasks', async () => {
            const sessions =
                await this.stores.fsEntry.getPendingEntriesBySessionIds(
                    uploadIds,
                );
            await runWithConcurrencyLimit(sessions, ENDED_AT_ONCE, (session) =>
                this.#quietly('upload left to its task', async () => {
                    if (session) await this.#discard(session);
                }),
            );
        });
    }

    // -- Internals ----------------------------------------------------
    //
    // An upload's row in `share_pending_uploads` says who may touch what it
    // left in storage: nobody but the request that claimed it, or, while it is
    // open, whoever deletes the row.

    /**
     * Charges the owner for what a file took of storage, once it is there. The
     * routes charge nothing: whatever else visitors do is not the owner's.
     */
    #bill(owner: Actor, { multipartPartCount }: PendingUploadSession): void {
        const usageType = STORAGE_OP_USAGE_TYPES.write;
        // Beside its parts, one request created the upload and one ended it.
        const usageAmount = (multipartPartCount ?? 1) + 2;
        void this.#quietly('file not billed', () =>
            this.services.metering.bufferIncrementUsages(owner, [
                {
                    usageType,
                    usageAmount,
                    costOverride: STORAGE_OP_COSTS[usageType] * usageAmount,
                },
            ]),
        );
    }

    /** Takes an upload over for this request, and counts its file. */
    async #claim(
        uploadId: string,
        nonce: string,
        { shareId, size, claim }: LinkUpload & { shareId: number },
    ): Promise<boolean> {
        const { linkUpload } = this.stores;
        try {
            return await linkUpload.claim({
                uploadId,
                shareId,
                nonce,
                size,
                claim: claim!,
            });
        } catch (err) {
            // It may have gone through all the same.
            if ((await linkUpload.get(uploadId))?.claim === claim) return true;
            throw err;
        }
    }

    /**
     * Settles an upload that nobody will finish any more: its file, if that is
     * in the folder, or null once nothing is left of it. Throws while neither
     * is sure.
     */
    async #undo(
        upload: LeftUpload,
        claimed: LinkUpload | null,
    ): Promise<FSEntry | null> {
        const { linkUpload } = this.stores;
        const placed = await this.services.fs.dropUnusedUpload(upload);
        if (placed) await linkUpload.settle(upload.uploadId);
        else if (claimed) await linkUpload.giveBack(upload.uploadId, claimed);
        return placed;
    }

    /** Runs once an upload's time is up, for what no request settled. */
    async #settleLeft(upload: LeftUpload): Promise<void> {
        const { fsEntry, linkUpload } = this.stores;
        const { uploadId } = upload;
        await linkUpload.drop(uploadId);
        const session = await fsEntry.getPendingEntryBySessionId(uploadId);
        // Its file arrived, even if the owner has deleted it since.
        if (session?.status === 'completed') return linkUpload.settle(uploadId);
        await this.#undo(upload, await linkUpload.get(uploadId));
    }

    /** Ends an upload nobody has claimed. False if somebody has, or did. */
    async #discard(session: PendingUploadSession): Promise<boolean> {
        const { sessionId, userId, uploadLink } = session;
        if (!(await this.stores.linkUpload.drop(sessionId))) return false;
        await this.#quietly('parts not dropped yet', () =>
            this.services.fs.abortUrlWrite(userId, sessionId, uploadLink!.uid),
        );
        return true;
    }

    /** Ends an upload for `reason`, unless another request got there first. */
    async #refuse(
        session: PendingUploadSession,
        reason: unknown,
    ): Promise<null> {
        if (await this.#discard(session)) throw reason;
        return this.#assertArrived(session);
    }

    /**
     * Null if the file of an upload that this request can't finish is there.
     * Throws `reason` if it never will be.
     */
    async #assertArrived(
        session: PendingUploadSession,
        reason: unknown = uploadFailed(),
    ): Promise<null> {
        const fate = await this.#fateOf(session);
        if (fate === 'arrived') return null;
        throw fate === 'claimed' ? beingFinished() : reason;
    }

    async #fateOf({
        sessionId,
        objectKey,
    }: PendingUploadSession): Promise<'arrived' | 'claimed' | 'over'> {
        // The claim first: it goes only once the file is there or given up.
        const upload = await this.stores.linkUpload.get(sessionId);
        if (await this.stores.fsEntry.getEntryByUuidFromPrimary(objectKey)) {
            return 'arrived';
        }
        return upload?.claim ? 'claimed' : 'over';
    }

    /**
     * An upload started through the link this token names, dead or not. The
     * token's signature isn't checked: giving an upload up has to work once the
     * link has ended, and its id is a visitor's alone.
     */
    async #session(
        token: unknown,
        uploadId: unknown,
    ): Promise<PendingUploadSession> {
        const parsed = fileLibrarySwitches(this.config).uploadLinks
            ? parsePublicLinkToken(token)
            : null;
        if (!parsed) throw linkNotFound();
        const session =
            typeof uploadId === 'string' && uploadId
                ? await this.stores.fsEntry.getPendingEntryBySessionId(uploadId)
                : null;
        if (!session || session.uploadLink?.uid !== parsed.shareUid) {
            throw uploadNotFound();
        }
        return session;
    }

    /** Signs the parts of a file, and holds its place in the link. */
    async #sign(link: OpenUploadLink, name: string, size: number) {
        const ownerId = link.folder.userId;
        const expiresInSeconds = uploadSeconds(size);
        let upload;
        try {
            upload = await this.services.fs.startUrlWrite(
                ownerId,
                {
                    fileMetadata: {
                        // A place of its own until it has arrived and its name
                        // is picked, so nobody learns which names are taken.
                        path: `${link.folder.path}/${randomUUID()}`,
                        size,
                        contentType: storedFileType(name),
                        multipartPartSize: uploadPartSize(size),
                    },
                    // Storage holds nothing under the file's key until it is
                    // completed, and the addresses are dead from then on. The
                    // one of a single upload could replace the file later.
                    uploadMode: 'multipart',
                    expiresInSeconds,
                },
                undefined,
                { uid: link.uid, name },
            );
        } catch (err) {
            if (
                isHttpError(err) &&
                err.legacyCode === 'storage_limit_reached'
            ) {
                throw linkFull();
            }
            throw err;
        }
        const { sessionId: uploadId, bucket, bucketRegion, objectKey } = upload;
        const { linkUpload } = this.stores;
        const [placed, queued] = await Promise.allSettled([
            linkUpload.place({
                uploadId,
                shareId: link.shareId,
                size,
                deadline: upload.expiresAt,
                maxOpen: MAX_OPEN_UPLOADS,
            }),
            this.services.backgroundTasks.invoke(
                DROP_TASK,
                uploadId,
                {
                    uploadId,
                    bucket,
                    bucketRegion,
                    objectKey,
                    multipartUploadId: upload.multipartUploadId!,
                } satisfies LeftUpload,
                { delayMs: expiresInSeconds * 1000 + DROP_GRACE_MS },
            ),
        ]);
        if (
            placed.status === 'fulfilled' &&
            placed.value &&
            queued.status === 'fulfilled'
        ) {
            return upload;
        }
        await this.#quietly('place not given back', () =>
            linkUpload.drop(uploadId),
        );
        await this.services.fs.abortUrlWrite(ownerId, uploadId, link.uid);
        if (queued.status === 'rejected') throw queued.reason;
        if (placed.status === 'rejected') throw placed.reason;
        // Others took the room since it was read. The next try says which.
        throw tooManyUploads();
    }

    /**
     * Where a file may go: under its name, a numbered one, or one that nobody
     * has to look for. All read at once, however often the name was sent. A
     * name taken since then is found when the file's row is written.
     */
    async #pathsFor(folder: FSEntry, name: string): Promise<string[]> {
        const at = (ending: string) =>
            `${folder.path}/${nameWithEnding(name, ending)}`;
        const paths = [
            `${folder.path}/${name}`,
            ...Array.from({ length: NUMBERED_NAMES }, (_, i) =>
                at(` (${i + 1})`),
            ),
        ];
        const found = await this.stores.fsEntry.getEntriesByPathsForUser(
            folder.userId,
            paths,
            {
                skipCache: true,
                crossNamespace: true,
                foldedNames: true,
            },
        );
        const random = () => at(` ${randomBytes(4).toString('hex')}`);
        return [...paths.filter((_, i) => !found[i]), random(), random()];
    }

    /**
     * Who can see each folder besides those its owner named: nobody (null), or
     * by what. 'unknown' when what it lies in can't be told.
     */
    async #exposure(
        folders: Pick<FSEntry, 'uuid' | 'userId'>[],
    ): Promise<Map<string, UploadLinkPause | 'unknown' | null>> {
        const [first] = folders;
        if (!first) return new Map();
        const chains = await Promise.all(
            folders.map((folder) =>
                this.stores.fsEntry.getAncestorsFromPrimary(folder.uuid),
            ),
        );
        const ids = [
            ...new Set(
                chains.flatMap((chain) => chain.ancestors.map(({ id }) => id)),
            ),
        ];
        const [sites, shared] = await Promise.all([
            this.stores.subdomain.servedRootDirIds(ids),
            this.stores.share.listAnyoneOnFsentries(ids, first.userId, {
                primary: true,
            }),
        ]);
        const links = new Set(
            shared.map((row: { fsentry_id: number }) => Number(row.fsentry_id)),
        );
        return new Map(
            folders.map(({ uuid }, i) => {
                const { ancestors, complete } = chains[i]!;
                const any = (of: Set<number>) =>
                    ancestors.some(({ id }) => of.has(id));
                if (any(sites)) return [uuid, 'publishedSite'];
                // The home folder is the last.
                if (complete && ancestors.at(-2)?.name === 'Public') {
                    return [uuid, 'publicFolder'];
                }
                if (any(links)) return [uuid, 'sharedWithAnyone'];
                return [uuid, complete ? null : 'unknown'];
            }),
        );
    }

    /** Runs a step whose failure must not change the answer. */
    async #quietly(what: string, run: () => Promise<unknown>): Promise<void> {
        try {
            await run();
        } catch (err) {
            console.warn(`[share] ${what}:`, err);
        }
    }
}
