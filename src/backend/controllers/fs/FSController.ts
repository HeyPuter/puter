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

import Busboy from 'busboy';
import type { Request, Response } from 'express';
import { posix as pathPosix } from 'node:path';
import type { Actor } from '../../core/actor.js';
import { Context } from '../../core/context.js';
import { HttpError } from '../../core/http/HttpError.js';
import { Controller, Get, Post } from '../../core/http/decorators.js';
import { asNumber, asRecord } from '../../core/http/requestBody.js';
import type { RouteRateLimit } from '../../core/http/types.js';
import {
    FS_ROUTE_REFUSAL,
    type ResourceDescriptor,
} from '../../services/acl/ACLService.js';
import {
    isFileSearchRequest,
    isNameSearchRequest,
    parseFileSearchCountsRequest,
    parseFileSearchRequest,
} from '../../services/fileSearch/searchRequest.js';
import { clientParentUid } from '../../services/fs/rootListing.js';
import { appDataScopeForActor } from '../../services/permission/appDataScopes.js';
import {
    expandTildePath,
    isOwnersTrash,
    normalizeAbsolutePath,
} from '../../services/fs/resolveNode.js';
import {
    maskPathForRequest,
    resolveSharePath,
} from '../../services/fs/sharePathMask.js';
import type {
    CompleteWriteRequest,
    PreparedBatchWrite,
    SignedWriteRequest,
    SignedWriteResponse,
    SignMultipartPartsRequest,
    UploadedBatchWriteItem,
    UploadProgressTrackerLike,
    WriteGuiMetadata,
    WriteRequest,
    WriteResponse,
} from '../../services/fs/types.js';
import type {
    FSEntry,
    FSEntryWriteInput,
    PendingUploadSession,
} from '../../stores/fs/FSEntry.js';
import type { FSEntryPage } from '../../stores/fs/FSEntryStore.js';
import {
    awaitLater,
    runWithConcurrencyLimit,
    runWithConcurrencyLimitSettled,
} from '../../util/concurrency.js';
import {
    isOversizedThumbnail,
    MAX_THUMBNAIL_BYTES,
} from '../../util/thumbnailSize.js';
import { listClientShares } from '../share/clientShare.js';
import { SHARE_LIST_LIMIT } from '../share/limits.js';
import { consumeRouteRateLimit } from '../../core/http/middleware/rateLimit.js';
import type { MetadataValue } from '../../stores/fileMetadata/types.js';
import {
    assertFileLibraryEnabled,
    fileLibraryFor,
} from '../../util/fileLibrary.js';
import { PuterController } from '../types.js';
import { STORAGE_OP_COSTS } from '../../services/metering/costs.js';
import { assertActorCanUseStorage } from '../../services/metering/enforcement.js';
import {
    FS_BATCH_WRITE_MAX_ITEMS,
    FS_MULTIPART_LIMIT,
    FS_MULTIPART_MAX_PARTS,
    FS_MUTATE_LIMIT,
    FS_READ_CONCURRENT,
    FS_READ_LIMIT,
    FS_READDIR_LIMIT,
    FS_SEARCH_CONCURRENT,
    FS_SEARCH_COUNT_CONCURRENT,
    FS_SEARCH_COUNT_LIMIT,
    FS_SEARCH_LIMIT,
    FS_SEARCH_REQUEST_LIMIT,
    FS_STAT_LIMIT,
    FS_WRITE_CONCURRENT,
    FS_WRITE_LIMIT,
} from './limits.js';
import { storageAllowanceMaxOf, toClientEntry } from './clientEntry.js';
import {
    assertAccess as assertLegacyAccess,
    emitGuiItemEvent,
    findOverwriteTarget,
    fsEntryMimeType,
    type GuiItemEventName,
    loadLegacyAssociatedApps,
    replacedByMove,
    resolveOrNotFound,
    resolveReadRange,
    sendDownload,
    signEntryThumbnail,
} from './legacyFsHelpers.js';
import type {
    ClientCompleteWriteResponse,
    ClientFSEntry,
    ClientReaddirEntry,
    ClientSearchCounts,
    ClientSearchResult,
    ClientSignedWriteResponse,
    ClientSignMultipartPartsResponse,
    ClientWriteResponse,
} from './requestTypes.js';
import type {
    AbortWriteRequest,
    BatchWriteManifest,
    BatchWriteManifestItem,
    ParsedMultipartBatchManifest,
    RouteParams,
    ThumbnailUploadPrepareItem,
    ThumbnailUploadPreparePayload,
} from './types.js';
import { malformedMultipart } from './malformedMultipart.js';
class UploadProgressTracker implements UploadProgressTrackerLike {
    total = 0;
    progress = 0;
    #listeners: Array<(delta: number) => void> = [];

    setTotal(value: number) {
        this.total = value;
    }

    add(amount: number) {
        this.progress += amount;
        for (const listener of this.#listeners) {
            listener(amount);
        }
    }

    subscribe(callback: (delta: number) => void) {
        this.#listeners.push(callback);
        return {
            detach: () => {
                const idx = this.#listeners.indexOf(callback);
                if (idx !== -1) this.#listeners.splice(idx, 1);
            },
        };
    }
}

// Hard cap on how many levels below the target a recursive readdir descends.
const MAX_READDIR_DEPTH = 10;
const DEFAULT_BATCH_ACL_CHECK_CONCURRENCY = 32;
const METADATA_CHECK_CONCURRENCY = 8;
/** Entries on one page of a listing with metadata. */
const MAX_METADATA_PAGE = 1000;
const DEFAULT_BATCH_WRITE_SIDE_EFFECT_CONCURRENCY = 8;

/** An app that names no folder only gets the name search. */
const asksForFileSearch = (req: Request): boolean => {
    const body = asRecord(req.body);
    return (
        isFileSearchRequest(body) &&
        !(req.actor?.effectiveApp && (body.path ?? undefined) === undefined)
    );
};

@Controller('/fs')
export class FSController extends PuterController {
    // Object-store requests are reported here because the filesystem is what
    // makes them. Bytes leaving the server are not: they are metered for every
    // response, so `MeteringService` prices them.
    override getReportedCosts() {
        return Object.entries(STORAGE_OP_COSTS).map(
            ([usageType, ucentsPerUnit]) => ({
                usageType,
                ucentsPerUnit,
                unit: 'operation',
                source: 'controller:fs',
            }),
        );
    }

    // Write routes admit scoped access tokens for the same reason the reads
    // do (see the note above `/stat`): every handler authorizes the target
    // through the ACL, which intersects a token's grant with its issuer's, so
    // a token writes exactly where it was granted write — the parity WebDAV
    // already has. Upload sessions are re-checked on complete, sign and abort.
    @Post('/startWrite', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        requireCredits: 'storageReserve',
        rateLimit: FS_MULTIPART_LIMIT,
    })
    async startWrite(
        req: Request<RouteParams, null, SignedWriteRequest>,
        res: Response<ClientSignedWriteResponse>,
    ) {
        const userId = this.#getActorUserId(req);
        const storageAllowanceMax = this.#getStorageAllowanceMaxOverride(req);
        const requestBody = this.#withGuiMetadata(
            this.#requireObjectBody(req.body),
            req.body,
        );
        requestBody.fileMetadata = await this.#normalizeFileMetadataPath(
            req,
            requestBody.fileMetadata,
            requestBody,
        );
        requestBody.fileMetadata = await this.#resolveAssociatedAppMetadata(
            requestBody.fileMetadata,
            requestBody,
            undefined,
            userId,
        );
        await this.#assertWriteAccess(req, requestBody.fileMetadata, {
            pathAlreadyNormalized: true,
        });

        const { response, createdDirectoryEntries } =
            await this.services.fs.startUrlWriteWithCreatedDirectories(
                userId,
                requestBody,
                storageAllowanceMax,
            );
        await this.#attachSignedThumbnailUploadTargets(
            [requestBody],
            [response],
        );
        if (!requestBody.directory) {
            await this.#runNonCritical(async () => {
                await this.#emitGuiPendingWriteEvent(
                    userId,
                    requestBody,
                    response,
                );
            }, 'emitStartWritePendingEvent');
        }
        if (createdDirectoryEntries.length > 0) {
            void this.#runNonCritical(async () => {
                for (const createdDirectoryEntry of createdDirectoryEntries) {
                    await this.#emitGuiWriteEvent(
                        'outer.gui.item.added',
                        createdDirectoryEntry,
                        requestBody.guiMetadata,
                    );
                }
            }, 'emitStartWriteDirectoryEvents');
        }
        res.json(
            this.#withoutStorageInternals(this.#withClientFsEntry(response)),
        );
    }

    @Post('/startBatchWrite', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        requireCredits: 'storageReserve',
        rateLimit: FS_MULTIPART_LIMIT,
    })
    async startBatchWrites(
        req: Request<RouteParams, null, SignedWriteRequest[]>,
        res: Response<ClientSignedWriteResponse[]>,
    ) {
        const userId = this.#getActorUserId(req);
        const storageAllowanceMax = this.#getStorageAllowanceMaxOverride(req);
        const appUidLookupCache = new Map<string, Promise<number | null>>();
        this.#assertBatchItemCount(req.body);
        const requests = Array.isArray(req.body)
            ? await Promise.all(
                  req.body.map(async (requestBody) => {
                      const normalizedRequestBody = this.#withGuiMetadata(
                          this.#requireObjectBody(requestBody),
                          req.body,
                      );
                      normalizedRequestBody.fileMetadata =
                          await this.#normalizeFileMetadataPath(
                              req,
                              normalizedRequestBody.fileMetadata,
                              normalizedRequestBody,
                          );
                      normalizedRequestBody.fileMetadata =
                          await this.#resolveAssociatedAppMetadata(
                              normalizedRequestBody.fileMetadata,
                              normalizedRequestBody,
                              appUidLookupCache,
                              userId,
                          );
                      return normalizedRequestBody;
                  }),
              )
            : [];
        await this.#assertBatchWriteAccess(
            req,
            requests.map((requestBody) => requestBody.fileMetadata),
            { pathAlreadyNormalized: true },
        );

        const { responses, createdDirectoryEntries } =
            await this.services.fs.batchStartUrlWritesWithCreatedDirectories(
                userId,
                requests,
                storageAllowanceMax,
            );
        // By entry: a directory may be stored under another spelling of the
        // requested path.
        const directoryGuiMetadataByUid = new Map<
            string,
            WriteGuiMetadata | undefined
        >(
            requests.flatMap((request, index) => {
                const entryUid = responses[index]?.entryUid;
                return request.directory && entryUid
                    ? [[entryUid, request.guiMetadata] as const]
                    : [];
            }),
        );
        const emittedDirectoryPaths = new Set<string>();

        await this.#attachSignedThumbnailUploadTargets(requests, responses);
        await this.#runNonCritical(async () => {
            await runWithConcurrencyLimit(
                responses,
                32,
                async (writeResponse, index) => {
                    const requestBody = requests[index];
                    if (requestBody && writeResponse) {
                        if (!requestBody.directory) {
                            await this.#emitGuiPendingWriteEvent(
                                userId,
                                requestBody,
                                writeResponse,
                            );
                        }
                    }
                },
            );
        }, 'emitStartBatchWritePendingEvents');
        if (createdDirectoryEntries.length > 0) {
            void this.#runNonCritical(async () => {
                for (const createdDirectoryEntry of createdDirectoryEntries) {
                    if (emittedDirectoryPaths.has(createdDirectoryEntry.path)) {
                        continue;
                    }
                    emittedDirectoryPaths.add(createdDirectoryEntry.path);
                    await this.#emitGuiWriteEvent(
                        'outer.gui.item.added',
                        createdDirectoryEntry,
                        directoryGuiMetadataByUid.get(
                            createdDirectoryEntry.uuid,
                        ),
                    );
                }
            }, 'emitStartBatchWriteDirectoryEvents');
        }
        res.json(
            responses.map((r) =>
                this.#withoutStorageInternals(this.#withClientFsEntry(r)),
            ),
        );
    }

    @Post('/completeWrite', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        requireCredits: 'storageReserve',
        rateLimit: FS_MULTIPART_LIMIT,
    })
    async completeWrite(
        req: Request<RouteParams, null, CompleteWriteRequest>,
        res: Response<ClientCompleteWriteResponse>,
    ) {
        const userId = this.#getActorUserId(req);
        const requestBody = this.#withGuiMetadata(
            this.#requireObjectBody(req.body),
            req.body,
        );
        this.#assertNoInlineSignedThumbnailData(requestBody.thumbnailData);
        await this.#assertUploadSessionWriteAccess(req, userId, [
            requestBody.uploadId,
        ]);

        const { thumbnailSessionKey, ...response } =
            await this.services.fs.completeUrlWrite(userId, requestBody);
        const writeResponse = await this.#applyWriteResponseSideEffects(
            userId,
            {
                fsEntry: response.fsEntry,
                wasOverwrite: response.wasOverwrite,
                requestedThumbnail: response.requestedThumbnail,
                contentHashSha256: null,
                thumbnailSessionKey,
            },
            requestBody.guiMetadata,
        );
        res.json(
            this.#withRequiredClientFsEntry({
                ...response,
                fsEntry: writeResponse.fsEntry,
            }),
        );
    }

    @Post('/completeBatchWrite', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        requireCredits: 'storageReserve',
        rateLimit: FS_MULTIPART_LIMIT,
    })
    async completeBatchWrites(
        req: Request<RouteParams, null, CompleteWriteRequest[]>,
        res: Response<ClientCompleteWriteResponse[]>,
    ) {
        const userId = this.#getActorUserId(req);
        this.#assertBatchItemCount(req.body);
        const requests = Array.isArray(req.body)
            ? req.body.map((requestBody) => {
                  return this.#withGuiMetadata(
                      this.#requireObjectBody(requestBody),
                      req.body,
                  );
              })
            : [];
        for (const requestBody of requests) {
            this.#assertNoInlineSignedThumbnailData(requestBody.thumbnailData);
        }
        await this.#assertUploadSessionWriteAccess(
            req,
            userId,
            requests.map((requestBody) => requestBody.uploadId),
        );
        const response = await this.services.fs.batchCompleteUrlWrite(
            userId,
            requests,
        );
        const withSideEffects = await this.#applyWriteResponsesSideEffects(
            userId,
            response.map((writeResponse, index) => {
                const write: WriteResponse = {
                    fsEntry: writeResponse.fsEntry,
                    wasOverwrite: writeResponse.wasOverwrite,
                    requestedThumbnail: writeResponse.requestedThumbnail,
                    contentHashSha256: null,
                    thumbnailSessionKey: writeResponse.thumbnailSessionKey,
                };
                return {
                    response: write,
                    guiMetadata: requests[index]?.guiMetadata,
                };
            }),
            DEFAULT_BATCH_WRITE_SIDE_EFFECT_CONCURRENCY,
        );
        const updatedResponse = response.map(
            ({ thumbnailSessionKey: _, ...writeResponse }, index) => ({
                ...writeResponse,
                fsEntry:
                    withSideEffects[index]?.fsEntry ?? writeResponse.fsEntry,
            }),
        );
        res.json(
            updatedResponse.map((r) => this.#withRequiredClientFsEntry(r)),
        );
    }

    @Post('/abortWrite', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        rateLimit: FS_MULTIPART_LIMIT,
    })
    async abortWrite(
        req: Request<RouteParams, null, AbortWriteRequest>,
        res: Response<{ ok: true }>,
    ) {
        const userId = this.#getActorUserId(req);
        if (!req.body?.uploadId) {
            throw new HttpError(400, 'Missing uploadId', {
                legacyCode: 'bad_request',
            });
        }

        // An unknown id stays a no-op, as it always was.
        try {
            await this.services.fs.getUploadSessions(userId, [
                req.body.uploadId,
            ]);
        } catch (error) {
            if (!(error instanceof HttpError && error.statusCode === 404)) {
                throw error;
            }
            res.json({ ok: true });
            return;
        }
        // Same re-check as complete/sign: a scoped token may only abort an
        // upload whose target it could write.
        await this.#assertUploadSessionWriteAccess(req, userId, [
            req.body.uploadId,
        ]);

        await this.services.fs.abortUrlWrite(userId, req.body.uploadId);
        res.json({ ok: true });
    }

    @Post('/signMultipartParts', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        requireCredits: 'storageReserve',
        rateLimit: FS_MULTIPART_LIMIT,
    })
    async signMultipartParts(
        req: Request<RouteParams, null, SignMultipartPartsRequest>,
        res: Response<ClientSignMultipartPartsResponse>,
    ) {
        const userId = this.#getActorUserId(req);
        const partNumbers = req.body?.partNumbers;
        if (
            Array.isArray(partNumbers) &&
            partNumbers.length > FS_MULTIPART_MAX_PARTS
        ) {
            throw new HttpError(
                400,
                `Too many partNumbers in one request (max ${FS_MULTIPART_MAX_PARTS})`,
                { legacyCode: 'bad_request' },
            );
        }
        const sessions = await this.#assertUploadSessionWriteAccess(
            req,
            userId,
            [req.body?.uploadId],
        );
        const response = await this.services.fs.signMultipartParts(
            userId,
            req.body,
            sessions?.[0],
        );
        res.json(this.#withoutStorageInternals(response));
    }

    @Post('/write', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        requireCredits: 'storageReserve',
        rateLimit: FS_WRITE_LIMIT,
        concurrent: FS_WRITE_CONCURRENT,
    })
    async write(
        req: Request<RouteParams, null, WriteRequest>,
        res: Response<ClientWriteResponse>,
    ) {
        const userId = this.#getActorUserId(req);
        const storageAllowanceMax = this.#getStorageAllowanceMaxOverride(req);
        const requestBody = this.#withGuiMetadata(
            this.#requireObjectBody(req.body),
            req.body,
        );
        requestBody.fileMetadata = await this.#normalizeFileMetadataPath(
            req,
            requestBody.fileMetadata,
            requestBody,
        );
        requestBody.fileMetadata = await this.#resolveAssociatedAppMetadata(
            requestBody.fileMetadata,
            requestBody,
            undefined,
            userId,
        );
        await this.#assertWriteAccess(req, requestBody.fileMetadata, {
            pathAlreadyNormalized: true,
        });
        const normalizedPath = await this.#resolveClientPath(
            requestBody.fileMetadata.path,
        );
        const uploadTracker = await this.#createUploadTracker(
            userId,
            normalizedPath,
            normalizedPath,
            asNumber(requestBody.fileMetadata.size ?? 0),
            requestBody.guiMetadata,
        );
        const response = await this.services.fs.write(
            userId,
            requestBody,
            uploadTracker,
            storageAllowanceMax,
        );
        const updatedResponse = await this.#applyWriteResponseSideEffects(
            userId,
            response,
            requestBody.guiMetadata,
        );
        res.json(this.#withRequiredClientFsEntry(updatedResponse));
    }

    @Post('/batchWrite', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        requireCredits: 'storageReserve',
        rateLimit: FS_WRITE_LIMIT,
        concurrent: FS_WRITE_CONCURRENT,
    })
    async batchWrites(
        req: Request<RouteParams, null, WriteRequest[]>,
        res: Response<ClientWriteResponse[]>,
    ) {
        const userId = this.#getActorUserId(req);
        const storageAllowanceMax = this.#getStorageAllowanceMaxOverride(req);
        const requestMode = this.#resolveBatchWriteRequestMode(req);
        const appUidLookupCache = new Map<string, Promise<number | null>>();
        if (requestMode === 'multipart') {
            let parsedManifest: ParsedMultipartBatchManifest | null = null;
            let preparedBatch: PreparedBatchWrite | null = null;
            let acceptedFileMetadata: FSEntryWriteInput[] = [];
            let manifestPreparationPromise: Promise<void> | null = null;
            let parseFailure: Error | null = null;
            const uploadPromises: Promise<UploadedBatchWriteItem | null>[] = [];
            const uploadedIndexes = new Set<number>();
            // Prepared indexes whose upload reached the store. One that then
            // failed may have been stored all the same.
            const startedIndexes = new Set<number>();
            let uploadFailure: unknown;
            let stopWaitingForBody = (): void => undefined;
            // Manifest indexes are client-chosen and may skip values (an
            // ignored `.DS_Store`, or a sparse numbering). `prepareBatchWrites`
            // re-indexes by array position, so the two spaces have to be
            // bridged explicitly or file parts get paired with the wrong item.
            const preparedIndexByManifestIndex = new Map<number, number>();
            let fileOrderIndex = 0;

            const failParse = (error: unknown) => {
                if (parseFailure) {
                    return;
                }
                if (error instanceof Error) {
                    parseFailure = error;
                    return;
                }
                parseFailure = new Error(String(error));
            };

            let busboy: ReturnType<typeof Busboy>;
            try {
                busboy = Busboy({ headers: req.headers });
            } catch (error) {
                throw malformedMultipart(error);
            }

            busboy.on('field', (fieldName, value, info) => {
                if (
                    (info as unknown as { filenameTruncated: string })
                        .filenameTruncated ||
                    info.nameTruncated ||
                    info.valueTruncated
                ) {
                    failParse(
                        new HttpError(
                            400,
                            'Batch write manifest field is truncated',
                            { legacyCode: 'bad_request' },
                        ),
                    );
                    return;
                }
                if (fieldName !== 'manifest') {
                    return;
                }
                if (manifestPreparationPromise) {
                    failParse(
                        new HttpError(
                            409,
                            'Batch write manifest was provided more than once',
                            { legacyCode: 'conflict' },
                        ),
                    );
                    return;
                }

                try {
                    parsedManifest = this.#parseBatchWriteManifest(
                        value,
                        undefined,
                    );
                    const ignoredItemIndexes = new Set<number>();
                    parsedManifest = {
                        ...parsedManifest,
                        items: parsedManifest.items.map((item) => ({
                            ...item,
                            fileMetadata: this.#expandFileMetadataPath(
                                req,
                                item.fileMetadata,
                                item,
                            ),
                        })),
                        ignoredItemIndexes,
                    };
                    for (const item of parsedManifest.items) {
                        if (
                            this.#shouldIgnoreUploadPath(item.fileMetadata.path)
                        ) {
                            ignoredItemIndexes.add(item.index);
                        }
                    }
                    manifestPreparationPromise = (async () => {
                        try {
                            if (!parsedManifest) {
                                throw new HttpError(
                                    400,
                                    'Batch write manifest is missing',
                                    { legacyCode: 'bad_request' },
                                );
                            }
                            parsedManifest = {
                                ...parsedManifest,
                                items: await Promise.all(
                                    parsedManifest.items.map(async (item) => ({
                                        ...item,
                                        fileMetadata:
                                            await this.#resolveAssociatedAppMetadata(
                                                {
                                                    ...item.fileMetadata,
                                                    path: await this.#unmaskPath(
                                                        item.fileMetadata.path,
                                                    ),
                                                },
                                                item,
                                                appUidLookupCache,
                                                userId,
                                            ),
                                    })),
                                ),
                            };
                            const activeManifestItems =
                                parsedManifest.items.filter(
                                    (item) =>
                                        !parsedManifest?.ignoredItemIndexes?.has(
                                            item.index,
                                        ),
                                );

                            await this.#assertBatchWriteAccess(
                                req,
                                activeManifestItems.map(
                                    (item) => item.fileMetadata,
                                ),
                                { pathAlreadyNormalized: true },
                            );
                            acceptedFileMetadata = activeManifestItems.map(
                                (item) => item.fileMetadata,
                            );

                            activeManifestItems.forEach((item, position) => {
                                preparedIndexByManifestIndex.set(
                                    item.index,
                                    position,
                                );
                            });
                            preparedBatch =
                                await this.services.fs.prepareBatchWrites(
                                    userId,
                                    activeManifestItems.map((item) => ({
                                        fileMetadata: item.fileMetadata,
                                        thumbnailData: item.thumbnailData,
                                        guiMetadata: item.guiMetadata,
                                    })),
                                    storageAllowanceMax,
                                );
                            await this.services.fs.assertStorageAllowanceForPreparedBatch(
                                preparedBatch,
                                undefined,
                                storageAllowanceMax,
                            );
                        } catch (error) {
                            failParse(error);
                        }
                    })();
                } catch (error) {
                    failParse(error);
                }
            });

            busboy.on('file', (fieldName, stream) => {
                // Abandoning the body destroys the part being read with an
                // error, whether or not an upload is reading it yet.
                stream.on('error', () => undefined);
                const currentFileOrder = fileOrderIndex;
                fileOrderIndex++;
                const uploadPromise = (async () => {
                    try {
                        if (parseFailure) {
                            throw parseFailure;
                        }
                        if (!manifestPreparationPromise) {
                            throw new HttpError(
                                400,
                                'Batch write manifest must come before file content',
                                { legacyCode: 'bad_request' },
                            );
                        }

                        await manifestPreparationPromise;
                        if (parseFailure) {
                            throw parseFailure;
                        }
                        if (!parsedManifest || !preparedBatch) {
                            throw new HttpError(
                                400,
                                'Batch write manifest is missing',
                                { legacyCode: 'bad_request' },
                            );
                        }

                        const itemIndex = this.#resolveMultipartFileIndex(
                            fieldName,
                            currentFileOrder,
                            parsedManifest,
                        );
                        if (parsedManifest.ignoredItemIndexes.has(itemIndex)) {
                            if (!stream.readableEnded && !stream.destroyed) {
                                stream.resume();
                            }
                            return null;
                        }
                        if (uploadedIndexes.has(itemIndex)) {
                            throw new HttpError(
                                409,
                                `Duplicate file content for batch index ${itemIndex}`,
                                { legacyCode: 'conflict' },
                            );
                        }
                        uploadedIndexes.add(itemIndex);

                        const preparedIndex =
                            preparedIndexByManifestIndex.get(itemIndex);
                        const preparedItem =
                            preparedIndex === undefined
                                ? undefined
                                : preparedBatch.itemsByIndex.get(preparedIndex);
                        if (preparedIndex === undefined || !preparedItem) {
                            throw new HttpError(
                                400,
                                `Batch write metadata was not found for index ${itemIndex}`,
                                { legacyCode: 'bad_request' },
                            );
                        }

                        const uploadTracker = await this.#createUploadTracker(
                            userId,
                            preparedItem.objectKey,
                            preparedItem.normalizedInput.path,
                            preparedItem.normalizedInput.size,
                            preparedItem.guiMetadata,
                        );

                        startedIndexes.add(preparedIndex);
                        return await this.services.fs.uploadPreparedBatchItem({
                            preparedBatch,
                            itemIndex: preparedIndex,
                            fileContent: stream,
                            uploadTracker,
                        });
                    } catch (error) {
                        if (!stream.readableEnded && !stream.destroyed) {
                            stream.resume();
                        }
                        uploadFailure ??= error;
                        stopWaitingForBody();
                        throw error;
                    }
                })();
                uploadPromises.push(uploadPromise);
                // Failures are collected with `Promise.allSettled` once
                // parsing finishes, which is many ticks away — attach an
                // inert handler now so an immediate rejection (e.g. a file
                // part arriving before the manifest) isn't reported as an
                // unhandled rejection in the meantime.
                void uploadPromise.catch(() => undefined);
            });

            // The batch is decided when the body is parsed, an upload fails,
            // or the client goes away. Waiting on the parser alone would hold
            // a request whose client stopped sending for as long as it stays
            // connected.
            const bodyHandled = new Promise<void>((resolve) => {
                stopWaitingForBody = resolve;
            });
            let bodyAbandoned = false;
            busboy.on('error', (error) => {
                if (!bodyAbandoned) failParse(malformedMultipart(error));
                stopWaitingForBody();
            });
            busboy.once('close', stopWaitingForBody);
            const onRequestClose = () => {
                if (req.readableEnded) return;
                failParse(
                    new HttpError(
                        400,
                        'Request ended before the batch was complete',
                        { legacyCode: 'bad_request' },
                    ),
                );
                stopWaitingForBody();
            };
            req.once('close', onRequestClose);

            req.pipe(busboy);
            await bodyHandled;
            req.off('close', onRequestClose);
            if (req.complete === false) {
                // The rest of this body may never come, and the connection
                // cannot carry another request until it does.
                res.setHeader('Connection', 'close');
            }
            if (!req.readableEnded) {
                req.unpipe(busboy);
                req.resume();
            }
            if (!busboy.destroyed) {
                // Ends the parts still being read, so their uploads settle.
                bodyAbandoned = true;
                busboy.destroy(
                    new Error('Batch write ended before its body did'),
                );
            }
            // A manifest that failed to parse never sets
            // `manifestPreparationPromise`, so surface the real reason
            // (invalid JSON, bad item index, duplicate index → 409) before
            // falling back to "no manifest was sent at all". Scoped to that
            // case on purpose: with no prepared batch nothing can have been
            // uploaded, so there is nothing to clean up. A parse failure that
            // arrives *after* a manifest was accepted has to fall through to
            // the cleanup path below, which sweeps objects already in storage.
            if (parseFailure && !manifestPreparationPromise) {
                await Promise.allSettled(uploadPromises);
                throw parseFailure;
            }
            if (!manifestPreparationPromise) {
                await Promise.allSettled(uploadPromises);
                if (uploadFailure) throw uploadFailure;
                throw new HttpError(400, 'Batch write manifest is required', {
                    legacyCode: 'bad_request',
                });
            }
            await manifestPreparationPromise;
            const uploadResults = await Promise.allSettled(uploadPromises);
            const uploadedItems = uploadResults
                .filter(
                    (
                        result,
                    ): result is PromiseFulfilledResult<UploadedBatchWriteItem | null> =>
                        result.status === 'fulfilled',
                )
                .map((result) => result.value)
                .filter(
                    (uploadedItem): uploadedItem is UploadedBatchWriteItem =>
                        uploadedItem !== null,
                );
            if (parseFailure) {
                if (preparedBatch) {
                    await this.services.fs.cleanupPreparedBatchUploads(
                        preparedBatch,
                        uploadedItems,
                        startedIndexes,
                    );
                }
                throw parseFailure;
            }
            if (!preparedBatch) {
                throw new HttpError(
                    500,
                    'Failed to prepare batch write operation',
                    { legacyCode: 'internal_error' },
                );
            }
            const failedUpload = uploadResults.find(
                (result) => result.status === 'rejected',
            );
            if (failedUpload?.status === 'rejected') {
                await this.services.fs.cleanupPreparedBatchUploads(
                    preparedBatch,
                    uploadedItems,
                    startedIndexes,
                );
                // The first to fail: the rest may only have failed because
                // the body was abandoned.
                const reason = uploadFailure ?? failedUpload.reason;
                throw reason instanceof Error
                    ? reason
                    : new Error('Failed to upload multipart batch item');
            }

            // The body arrives for as long as the client takes, so the access
            // the manifest was accepted under is checked again before commit.
            try {
                await this.#assertBatchWriteAccess(req, acceptedFileMetadata, {
                    pathAlreadyNormalized: true,
                });
            } catch (error) {
                await this.services.fs.cleanupPreparedBatchUploads(
                    preparedBatch,
                    uploadedItems,
                );
                throw error;
            }

            const writeResponses =
                await this.services.fs.finalizePreparedBatchWrites(
                    preparedBatch,
                    uploadedItems,
                );
            const updatedResponses = await this.#applyWriteResponsesSideEffects(
                userId,
                writeResponses.map((writeResponse, index) => ({
                    response: writeResponse,
                    guiMetadata: preparedBatch?.items[index]?.guiMetadata,
                })),
                32,
            );
            res.json(
                updatedResponses.map((r) => this.#withRequiredClientFsEntry(r)),
            );
            return;
        }

        this.#assertBatchItemCount(req.body);
        const requests = Array.isArray(req.body)
            ? await Promise.all(
                  req.body.map(async (requestBody) => {
                      const normalizedRequestBody = this.#withGuiMetadata(
                          this.#requireObjectBody(requestBody),
                          req.body,
                      );
                      normalizedRequestBody.fileMetadata =
                          await this.#normalizeFileMetadataPath(
                              req,
                              normalizedRequestBody.fileMetadata,
                              normalizedRequestBody,
                          );
                      normalizedRequestBody.fileMetadata =
                          await this.#resolveAssociatedAppMetadata(
                              normalizedRequestBody.fileMetadata,
                              normalizedRequestBody,
                              appUidLookupCache,
                              userId,
                          );
                      return normalizedRequestBody;
                  }),
              )
            : [];
        const filteredRequests = requests.filter((requestBody) => {
            return !this.#shouldIgnoreUploadPath(requestBody.fileMetadata.path);
        });
        if (filteredRequests.length === 0) {
            res.json([]);
            return;
        }
        await this.#assertBatchWriteAccess(
            req,
            filteredRequests.map((requestBody) => requestBody.fileMetadata),
            { pathAlreadyNormalized: true },
        );

        const preparedBatch = await this.services.fs.prepareBatchWrites(
            userId,
            filteredRequests.map((requestBody) => ({
                fileMetadata: requestBody.fileMetadata,
                thumbnailData: requestBody.thumbnailData,
                guiMetadata: requestBody.guiMetadata,
            })),
            storageAllowanceMax,
        );
        await this.services.fs.assertStorageAllowanceForPreparedBatch(
            preparedBatch,
            undefined,
            storageAllowanceMax,
        );

        const uploadResults = await runWithConcurrencyLimitSettled(
            filteredRequests,
            8,
            async (requestBody, index) => {
                const preparedItem = preparedBatch.items[index];
                if (!preparedItem) {
                    throw new Error(
                        `Failed to resolve prepared batch item for index ${index}`,
                    );
                }
                const uploadTracker = await this.#createUploadTracker(
                    userId,
                    preparedItem.objectKey,
                    preparedItem.normalizedInput.path,
                    preparedItem.normalizedInput.size,
                    requestBody.guiMetadata,
                );
                return this.services.fs.uploadPreparedBatchItem({
                    preparedBatch,
                    itemIndex: preparedItem.index,
                    fileContent: requestBody.fileContent,
                    encoding: requestBody.encoding,
                    uploadTracker,
                });
            },
        );
        const uploadedItems = uploadResults
            .filter(
                (
                    result,
                ): result is PromiseFulfilledResult<UploadedBatchWriteItem> =>
                    result.status === 'fulfilled',
            )
            .map((result) => result.value);
        const failedUpload = uploadResults.find(
            (result) => result.status === 'rejected',
        );
        if (failedUpload?.status === 'rejected') {
            await this.services.fs.cleanupPreparedBatchUploads(
                preparedBatch,
                uploadedItems,
            );
            throw failedUpload.reason instanceof Error
                ? failedUpload.reason
                : new Error('Failed to upload batch write item');
        }

        const writeResponses =
            await this.services.fs.finalizePreparedBatchWrites(
                preparedBatch,
                uploadedItems,
            );
        const updatedResponses = await this.#applyWriteResponsesSideEffects(
            userId,
            writeResponses.map((writeResponse, index) => ({
                response: writeResponse,
                guiMetadata: filteredRequests[index]?.guiMetadata,
            })),
            32,
        );
        res.json(
            updatedResponses.map((r) => this.#withRequiredClientFsEntry(r)),
        );
    }

    // -- Read-side routes ------------------------------------------------

    // The read-side routes admit scoped access tokens: `#assertAccess` runs the
    // ACL against the token's grant intersected with its issuer's, so a token
    // reaches exactly what it was minted for. A background events handler
    // acts through one — its `user` is scoped to the subscription's grant.
    @Post('/stat', {
        subdomain: 'api',
        requireVerified: true,
        allowAccessToken: true,
        rateLimit: FS_STAT_LIMIT,
    })
    async statEntry(req: Request, res: Response) {
        const actor = this.#requireActor(req);
        const body = asRecord(req.body);
        const entry = await this.#resolveEntryForRequest(body);
        // One descriptor for both checks, so the chain is read at most once.
        const descriptor = this.services.acl.fsDescriptor(entry.path);
        await this.#assertAccess(actor, descriptor, 'see');

        const wantsSize = this.#toBoolean(body.return_size);
        const wantsShares = this.#toBoolean(body.return_shares);
        // `return_shares` is the share-listing route's work, so it spends from
        // the share-listing budget too, not just `fs:stat`'s.
        if (
            wantsShares &&
            !(await consumeRouteRateLimit(req, SHARE_LIST_LIMIT))
        ) {
            throw new HttpError(429, 'Too many requests.', {
                legacyCode: 'too_many_requests',
            });
        }
        // Over the owner's rows, so only for a caller who could list them.
        const mayReadSize =
            entry.isDir &&
            wantsSize &&
            (await this.#canAccess(actor, descriptor, 'list'));
        const wantsMetadata =
            this.#wantsCustomMetadata(actor, body) &&
            this.#hasCustomMetadata(entry) &&
            (await this.#canAccess(actor, descriptor, 'read'));

        const [
            subtreeSize,
            suggestedApps,
            shareFlags,
            shares,
            parentUid,
            metadata,
        ] = await Promise.all([
            mayReadSize
                ? this.services.fs.getSubtreeSize(entry.userId, entry.path)
                : undefined,
            this.services.suggestedApps.getSuggestedApps(entry),
            this.services.share.shareFlags(actor, [entry]),
            wantsShares
                ? listClientShares(
                      this.services.share,
                      this.clients.event,
                      actor,
                      entry.uuid,
                  )
                : undefined,
            clientParentUid(
                actor,
                entry,
                this.services.acl,
                this.stores.permission,
            ),
            wantsMetadata
                ? this.services.fileMetadata.getValuesFor([entry])
                : undefined,
        ]);
        entry.suggestedApps = suggestedApps;

        res.json({
            ...toClientEntry(
                entry,
                shareFlags.get(entry.uuid) ?? null,
                parentUid,
            ),
            ...(subtreeSize !== undefined ? { size: subtreeSize } : {}),
            ...(shares !== undefined ? { shares } : {}),
            ...(metadata
                ? { customMetadata: metadata.get(entry.uuid) ?? {} }
                : {}),
        });
    }

    /**
     * Sanitize the `fsEntry` a write response carries, leaving the rest of the
     * envelope (session id, presigned upload targets) untouched — those fields
     * are the point of the response. Applied at every `res.json` on the write
     * paths, which previously serialized the raw database row.
     *
     * The return type is the sanitized counterpart, so a caller cannot keep
     * treating the result as though it still held a full `FSEntry`.
     */
    #withClientFsEntry<T extends { fsEntry?: FSEntry }>(
        response: T,
    ): Omit<T, 'fsEntry'> & { fsEntry?: ClientFSEntry } {
        const { fsEntry, ...rest } = response;
        return {
            ...rest,
            ...(fsEntry ? { fsEntry: toClientEntry(fsEntry) } : {}),
        };
    }

    /**
     * Drop the storage internals from a presigned-upload envelope. The client
     * uploads to the presigned URLs, which already encode bucket and key, so
     * naming the physical location of a user's bytes buys the caller nothing.
     */
    #withoutStorageInternals<
        T extends { bucket: string; bucketRegion: string; objectKey: string },
    >(response: T): Omit<T, 'bucket' | 'bucketRegion' | 'objectKey'> {
        const { bucket, bucketRegion, objectKey, ...rest } = response;
        return rest;
    }

    /** Same, for the responses whose `fsEntry` is always present. */
    #withRequiredClientFsEntry<T extends { fsEntry: FSEntry }>(
        response: T,
    ): Omit<T, 'fsEntry'> & { fsEntry: ClientFSEntry } {
        return {
            ...response,
            fsEntry: toClientEntry(response.fsEntry),
        };
    }

    /**
     * `GET /fs/readdir` — same contract as the POST form, with parameters in
     * the query string instead of the body. A read as a GET is cacheable and
     * can authenticate via `?auth_token=`, which lets callers fetch a listing
     * without a JSON body. Every value arrives as a string, so parameter
     * parsing goes through the same coercion helpers the POST path uses.
     */
    @Get('/readdir', {
        subdomain: 'api',
        requireVerified: true,
        allowAccessToken: true,
        rateLimit: FS_READDIR_LIMIT,
    })
    async readdirEntriesViaGet(req: Request, res: Response) {
        return this.readdirEntries(req, res);
    }

    @Post('/readdir', {
        subdomain: 'api',
        requireVerified: true,
        allowAccessToken: true,
        rateLimit: FS_READDIR_LIMIT,
    })
    async readdirEntries(req: Request, res: Response) {
        const actor = this.#requireActor(req);
        // GET carries its parameters in the query string; POST in the body.
        const body = asRecord(req.method === 'GET' ? req.query : req.body);

        // Presence of `cursor` (null/empty means "first page") or
        // `includeTotal` opts into the paginated `{items, cursor?, total?}`
        // envelope. Legacy limit/offset requests keep the bare-array response.
        const includeTotal = this.#toBoolean(body.includeTotal) === true;
        const paginated =
            Object.prototype.hasOwnProperty.call(body, 'cursor') ||
            includeTotal;

        // `recursive` lists descendants (prefix scan) up to `depth` levels
        // below the target. Always paginated.
        const recursive = this.#toBoolean(body.recursive) === true;

        const customMetadata = this.#wantsCustomMetadata(actor, body);
        if (customMetadata && !paginated && !recursive) {
            throw new HttpError(
                400,
                '`customMetadata` needs a paged listing: pass `cursor`, null for the first page',
                { legacyCode: 'bad_request' },
            );
        }

        if (this.#isRootPathRef(body)) {
            if (recursive) {
                throw new HttpError(
                    400,
                    'recursive listing is not supported at the root',
                    { legacyCode: 'bad_request' },
                );
            }
            const { listRootEntries } =
                await import('../../services/fs/rootListing.js');
            const rootChildren = await listRootEntries(
                actor,
                this.stores.fsEntry,
                this.services.acl,
                this.stores.permission,
            );
            if (paginated) {
                res.json({
                    ...(await this.#toReaddirPage(
                        actor,
                        { entries: rootChildren },
                        customMetadata,
                    )),
                    ...(includeTotal ? { total: rootChildren.length } : {}),
                });
                return;
            }
            res.json(await this.#toReaddirEntries(actor, rootChildren));
            return;
        }

        const parent = await this.#resolveEntryForRequest(body);
        if (!parent.isDir) {
            throw new HttpError(400, 'Target is not a directory', {
                legacyCode: 'dest_is_not_a_directory',
            });
        }
        // Use the legacy access assertion so this endpoint stays behaviorally
        // identical to the `/readdir` route the SDK moved off of — same error
        // codes and the same app-actor 404 masking on denial.
        await assertLegacyAccess(this.services.acl, actor, parent.path, 'list');

        const asked = this.#toNumberOrUndefined(body.limit);
        const limit =
            customMetadata && asked !== undefined
                ? Math.min(asked, MAX_METADATA_PAGE)
                : asked;
        const offset = this.#toNumberOrUndefined(body.offset);
        const sortByRaw =
            typeof (body.sortBy ?? body.sort_by) === 'string'
                ? String(body.sortBy ?? body.sort_by).toLowerCase()
                : undefined;
        const sortBy =
            (['name', 'modified', 'type', 'size'] as const).find(
                (v) => v === sortByRaw,
            ) ?? null;
        const sortOrderRaw =
            typeof (body.sortOrder ?? body.sort_order) === 'string'
                ? String(body.sortOrder ?? body.sort_order).toLowerCase()
                : undefined;
        const sortOrder =
            (['asc', 'desc'] as const).find((v) => v === sortOrderRaw) ?? null;

        if (recursive) {
            const requestedDepth = this.#toNumberOrUndefined(body.depth);
            const maxDepth = Math.min(
                MAX_READDIR_DEPTH,
                Math.max(1, Math.floor(requestedDepth ?? MAX_READDIR_DEPTH)),
            );
            const [page, total] = await Promise.all([
                this.services.fs.listDirectoryTreePage(
                    parent.userId,
                    parent.path,
                    {
                        limit,
                        offset,
                        cursor:
                            typeof body.cursor === 'string'
                                ? body.cursor
                                : undefined,
                        maxDepth,
                        sortBy,
                        sortOrder,
                    },
                ),
                includeTotal
                    ? this.services.fs.countDirectoryTree(
                          parent.userId,
                          parent.path,
                          maxDepth,
                      )
                    : undefined,
            ]);
            res.json({
                ...(await this.#toReaddirPage(
                    actor,
                    page,
                    customMetadata,
                    parent,
                )),
                ...(total !== undefined ? { total } : {}),
            });
            return;
        }

        if (paginated) {
            const [page, total] = await Promise.all([
                this.services.fs.listDirectoryPage(parent.uuid, {
                    limit,
                    cursor:
                        typeof body.cursor === 'string'
                            ? body.cursor
                            : undefined,
                    sortBy,
                    sortOrder,
                }),
                includeTotal
                    ? this.services.fs.countDirectory(parent.uuid)
                    : undefined,
            ]);
            res.json({
                ...(await this.#toReaddirPage(
                    actor,
                    page,
                    customMetadata,
                    parent,
                )),
                ...(total !== undefined ? { total } : {}),
            });
            return;
        }

        const children = await this.services.fs.listDirectory(parent.uuid, {
            limit,
            offset,
            sortBy,
            sortOrder,
        });
        res.json(await this.#toReaddirEntries(actor, children));
    }

    /**
     * What a paged listing answers. With metadata it ends early where that gets
     * too much for one page; the root's, which has no cursor, goes on without.
     */
    async #toReaddirPage(
        actor: Actor,
        page: Pick<FSEntryPage, 'entries' | 'cursor'> & Partial<FSEntryPage>,
        customMetadata: boolean,
        parent?: FSEntry,
    ): Promise<{ items: ClientReaddirEntry[]; cursor?: string }> {
        const [items, metadata] = await Promise.all([
            this.#toReaddirEntries(actor, page.entries),
            customMetadata
                ? this.#readableMetadata(actor, page.entries, parent)
                : undefined,
        ]);
        const { entries, cursorAfter } = page;
        const end = (cursorAfter && metadata?.end) ?? entries.length;
        const cursor =
            end < entries.length
                ? cursorAfter!(entries[end - 1]!)
                : page.cursor;
        return {
            items: items.slice(0, end).map((item) => {
                const values = metadata?.values.get(item.uuid);
                return values ? { ...item, customMetadata: values } : item;
            }),
            ...(cursor ? { cursor } : {}),
        };
    }

    /**
     * Shape readdir entries in the v2 (camelCase) response shape, enriched with
     * the three fields the SDK cannot reconstruct on its own so it can rebuild
     * the v1 shape: `type` (MIME), a signed `thumbnail`, and `associatedApp`.
     * Attaches each entry's suggested apps first.
     */
    async #toReaddirEntries(
        actor: Actor,
        entries: FSEntry[],
    ): Promise<ClientReaddirEntry[]> {
        const [, appsById, shareFlags] = await Promise.all([
            this.#attachSuggestedApps(entries),
            loadLegacyAssociatedApps(this.stores.app, entries),
            this.services.share.shareFlags(actor, entries),
        ]);
        return Promise.all(
            entries.map(async (entry) => ({
                ...toClientEntry(
                    entry,
                    shareFlags.get(entry.uuid) ?? null,
                    await clientParentUid(
                        actor,
                        entry,
                        this.services.acl,
                        this.stores.permission,
                    ),
                ),
                // Fields the client cannot derive on its own.
                type: fsEntryMimeType(entry),
                thumbnail: await signEntryThumbnail(
                    this.clients.event,
                    entry.uuid,
                    entry.thumbnail,
                ),
                associatedApp:
                    entry.associatedAppId !== null
                        ? (appsById.get(entry.associatedAppId) ?? null)
                        : null,
            })),
        );
    }

    #wantsCustomMetadata(actor: Actor, body: Record<string, unknown>): boolean {
        return (
            fileLibraryFor(this.config, actor.user.id).metadata &&
            this.#toBoolean(body.customMetadata) === true
        );
    }

    /** Its owner has the last word on whether an entry has any to show. */
    #hasCustomMetadata(entry: FSEntry): boolean {
        return fileLibraryFor(this.config, entry.userId).metadata;
    }

    /**
     * The metadata of those of `listed` the actor can read, by uuid; a listing
     * can hold more than that. Read on `parent` covers all it lists. Only up to
     * `end`, where a page has to stop.
     */
    async #readableMetadata(
        actor: Actor,
        listed: FSEntry[],
        parent?: FSEntry,
    ): Promise<{
        values: Map<string, Record<string, MetadataValue>>;
        end: number;
    }> {
        const entries = listed.filter((entry) =>
            this.#hasCustomMetadata(entry),
        );
        const readsAll =
            parent !== undefined &&
            entries.length > 0 &&
            (await this.#canAccess(actor, parent.path, 'read'));
        const allowed = readsAll
            ? entries.map(() => true)
            : await runWithConcurrencyLimit(
                  entries,
                  METADATA_CHECK_CONCURRENCY,
                  (entry) => this.#canAccess(actor, entry.path, 'read'),
              );
        const readable = entries.filter((_, index) => allowed[index]);
        const { values, count } =
            await this.services.fileMetadata.getValuesForPage(readable);
        const beyond = readable[count];
        return {
            values: new Map(
                readable
                    .slice(0, count)
                    .map((entry) => [entry.uuid, values.get(entry.uuid) ?? {}]),
            ),
            end: beyond ? listed.indexOf(beyond) : listed.length,
        };
    }

    async #attachSuggestedApps(entries: FSEntry[]): Promise<void> {
        const suggestions =
            await this.services.suggestedApps.getSuggestedAppsForEntries(
                entries,
            );
        for (let index = 0; index < entries.length; index++) {
            const child = entries[index];
            if (child) {
                child.suggestedApps = suggestions[index] ?? [];
            }
        }
    }

    /** With filters, a folder, a total or paging. */
    @Post('/search', {
        subdomain: 'api',
        matches: asksForFileSearch,
        requireVerified: true,
        allowAccessToken: true,
        rateLimit: FS_SEARCH_REQUEST_LIMIT,
        concurrent: FS_SEARCH_CONCURRENT,
    })
    async searchFiles(req: Request, res: Response) {
        const actor = this.#requireActor(req);
        assertFileLibraryEnabled(this.config, 'metadata', actor.user.id);
        const body = asRecord(req.body);
        const request = parseFileSearchRequest(body);
        const folder = await this.#searchFolder(actor, request);
        if (!isNameSearchRequest(body)) await this.#assertCredits(req);
        if (request.includeTotal)
            await this.#chargeRateLimit(req, FS_SEARCH_COUNT_LIMIT);

        const found = await this.services.fileSearchQuery.search(
            actor,
            request,
            folder,
        );
        const items = await this.#toReaddirEntries(actor, found.entries);
        const { metadata } = found;
        const result: ClientSearchResult = {
            items: metadata
                ? items.map((item) => ({
                      ...item,
                      customMetadata: metadata.get(item.uuid) ?? {},
                  }))
                : items,
            ...(found.cursor ? { cursor: found.cursor } : {}),
            ...(found.total !== undefined ? { total: found.total } : {}),
            ...(found.indexing ? { indexing: true } : {}),
            ...(found.sharesOmitted ? { sharesOmitted: true } : {}),
        };
        res.json(result);
    }

    /** By name alone. */
    @Post('/search', {
        subdomain: 'api',
        requireVerified: true,
        rateLimit: FS_SEARCH_LIMIT,
        concurrent: FS_SEARCH_CONCURRENT,
    })
    async searchEntries(req: Request, res: Response) {
        const actor = this.#requireActor(req);
        const userId = this.#getActorUserId(req);
        const body = asRecord(req.body);
        const query =
            typeof body.query === 'string'
                ? body.query
                : typeof body.text === 'string'
                  ? body.text
                  : '';
        if (query.trim().length === 0) {
            throw new HttpError(400, 'Missing `query`', {
                legacyCode: 'bad_request',
            });
        }
        const limit = this.#toNumberOrUndefined(body.limit);
        const results = await this.services.fs.searchByName(
            userId,
            query,
            limit ?? 200,
            appDataScopeForActor(actor),
        );
        res.json(results.map((entry) => toClientEntry(entry)));
    }

    /** How many files a search finds, and by which values. */
    @Post('/search/counts', {
        subdomain: 'api',
        requireVerified: true,
        allowAccessToken: true,
        rateLimit: FS_SEARCH_COUNT_LIMIT,
        concurrent: FS_SEARCH_COUNT_CONCURRENT,
    })
    async countSearch(req: Request, res: Response) {
        const actor = this.#requireActor(req);
        assertFileLibraryEnabled(this.config, 'metadata', actor.user.id);
        const request = parseFileSearchCountsRequest(asRecord(req.body));
        const folder = await this.#searchFolder(actor, request);
        if (!folder && actor.effectiveApp) {
            throw new HttpError(400, 'An app has to name a folder in `path`', {
                legacyCode: 'bad_request',
            });
        }
        await this.#assertCredits(req);
        const { total, fields, indexing, sharesOmitted } =
            await this.services.fileSearchQuery.counts(actor, request, folder);
        const counts: ClientSearchCounts = {
            ...(total !== undefined ? { total } : {}),
            fields,
            ...(indexing ? { indexing: true } : {}),
            ...(sharesOmitted ? { sharesOmitted: true } : {}),
        };
        res.json(counts);
    }

    /**
     * `requireCredits`, for a route that is off for some accounts: they are
     * told that first, and nothing is bought for them.
     */
    #assertCredits(req: Request): Promise<void> {
        return assertActorCanUseStorage(
            this.services.metering,
            req.actor,
            this.config,
            { req, events: this.clients.event },
        );
    }

    /**
     * The folder a search names, which the actor can read. Refused while
     * metadata is off for its owner.
     */
    async #searchFolder(
        actor: Actor,
        { path }: { path?: string },
    ): Promise<FSEntry | undefined> {
        if (path === undefined) {
            // A scoped token was given items, so it has to say which it means.
            this.#refuseScopedToken(actor);
            return undefined;
        }
        const folder = await this.#resolveEntryForRequest({ path });
        await this.#assertAccess(actor, folder.path, 'read');
        assertFileLibraryEnabled(this.config, 'metadata', folder.userId);
        if (!folder.isDir) {
            throw new HttpError(400, 'Target is not a directory', {
                legacyCode: 'dest_is_not_a_directory',
            });
        }
        return folder;
    }

    /** What the route gate answers where it doesn't admit scoped tokens. */
    #refuseScopedToken(actor: Actor): void {
        if (!actor.accessToken || actor.accessToken.fullAccess) return;
        throw new HttpError(
            403,
            'Access tokens are not allowed to access this resource',
            { legacyCode: 'forbidden' },
        );
    }

    async #chargeRateLimit(req: Request, spec: RouteRateLimit): Promise<void> {
        if (await consumeRouteRateLimit(req, spec)) return;
        throw new HttpError(429, 'Too many requests.', {
            legacyCode: 'too_many_requests',
        });
    }

    @Get('/read', {
        subdomain: 'api',
        requireVerified: true,
        requireCredits: 'storageReserve',
        allowAccessToken: true,
        rateLimit: FS_READ_LIMIT,
        concurrent: FS_READ_CONCURRENT,
    })
    async readEntry(req: Request, res: Response) {
        const actor = this.#requireActor(req);
        const query = asRecord(req.query);
        const entry = await this.#resolveEntryForRequest(query);
        await this.#assertAccess(actor, entry.path, 'read');

        if (entry.isDir) {
            throw new HttpError(
                400,
                'Cannot read a directory; use /fs/readdir',
                { legacyCode: 'cannot_read_a_directory' },
            );
        }

        const download = await this.services.fs.readContent(entry, {
            range: resolveReadRange(req.headers.range, query),
            announce: true,
        });

        // Stored type is uploader-controlled and served inline on the api
        // origin, so active-document types (HTML/SVG/XML) are sandboxed.
        await sendDownload(res, entry, download, {
            disposition: 'inline',
            contentType: download.contentType,
            sandbox: true,
        });
    }

    // -- Mutation routes ------------------------------------------------

    @Post('/mkdir', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        rateLimit: FS_MUTATE_LIMIT,
    })
    async mkdirEntry(req: Request, res: Response) {
        const actor = this.#requireActor(req);
        const userId = this.#getActorUserId(req);
        const body = asRecord(req.body);
        const rawPath = typeof body.path === 'string' ? body.path : '';
        if (!rawPath.trim())
            throw new HttpError(400, 'Missing `path`', {
                legacyCode: 'bad_request',
            });

        // Normalize first: expands `~`, collapses `..`, ensures leading `/`
        // and no trailing `/`. Without this, parent-path derivation below
        // would compute a wrong parent for `~/...` inputs (e.g. dirname of
        // `/~/Documents/foo` is `/~/Documents`, not `/<username>/Documents`).
        const username = this.#getActorUsername(req);
        const path = await this.#resolveClientPath(rawPath, username);
        if (path === '/')
            throw new HttpError(400, 'Cannot mkdir at root', {
                legacyCode: 'bad_request',
            });

        const dedupeName =
            this.#toBoolean(body.dedupe_name ?? body.dedupeName) ?? false;
        await this.services.acl.assertFsCreate(actor, path, FS_ROUTE_REFUSAL);
        if (dedupeName) await this.#assertCanDedupeCreate(actor, path);

        const entry = await this.services.fs.mkdir(userId, {
            path,
            overwrite: this.#toBoolean(body.overwrite) ?? false,
            dedupeName,
            createMissingParents:
                this.#toBoolean(
                    body.create_missing_parents ??
                        body.create_missing_ancestors,
                ) ?? false,
        });
        this.#emitGuiItemEvent('outer.gui.item.added', entry);
        res.json(toClientEntry(entry));
    }

    @Post('/touch', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        rateLimit: FS_MUTATE_LIMIT,
    })
    async touchEntry(req: Request, res: Response) {
        const actor = this.#requireActor(req);
        const userId = this.#getActorUserId(req);
        const body = asRecord(req.body);
        const rawPath = typeof body.path === 'string' ? body.path : '';
        if (!rawPath.trim())
            throw new HttpError(400, 'Missing `path`', {
                legacyCode: 'bad_request',
            });

        const username = this.#getActorUsername(req);
        const path = await this.#resolveClientPath(rawPath, username);
        if (path === '/')
            throw new HttpError(400, 'Cannot touch root', {
                legacyCode: 'bad_request',
            });

        const parentPath = pathPosix.dirname(path);
        await this.#assertAccess(
            actor,
            parentPath === '/' ? path : parentPath,
            'write',
        );

        const entry = await this.services.fs.touch(userId, {
            path,
            setAccessed: this.#toBoolean(body.set_accessed_to_now) ?? false,
            setModified: this.#toBoolean(body.set_modified_to_now) ?? false,
            setCreated: this.#toBoolean(body.set_created_to_now) ?? false,
            createMissingParents:
                this.#toBoolean(body.create_missing_parents) ?? false,
        });
        res.json(toClientEntry(entry));
    }

    @Post('/rename', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        rateLimit: FS_MUTATE_LIMIT,
    })
    async renameEntry(req: Request, res: Response) {
        const actor = this.#requireActor(req);
        const body = asRecord(req.body);
        const newName = typeof body.new_name === 'string' ? body.new_name : '';
        if (!newName.trim())
            throw new HttpError(400, 'Missing `new_name`', {
                legacyCode: 'bad_request',
            });

        const entry = await this.#resolveEntryForRequest(body);
        await this.#assertAccess(actor, entry.path, 'write');

        const userId = this.#getActorUserId(req);
        const renamed = await this.services.fs.rename(userId, entry, newName);
        this.#emitGuiItemEvent('outer.gui.item.updated', renamed);
        res.json(toClientEntry(renamed));
    }

    @Post('/delete', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        rateLimit: FS_MUTATE_LIMIT,
    })
    async deleteEntry(req: Request, res: Response) {
        const actor = this.#requireActor(req);
        const userId = this.#getActorUserId(req);
        const body = asRecord(req.body);
        const entry = await this.#resolveEntryForRequest(body);
        await this.#assertAccess(actor, entry.path, 'write');

        const descendantsOnly = this.#toBoolean(body.descendants_only) ?? false;
        await this.services.fs.remove(userId, {
            entry,
            recursive: this.#toBoolean(body.recursive) ?? false,
            descendantsOnly,
        });
        // `descendants_only` lets the GUI keep the parent (e.g. Trash) and only
        // drop its children.
        this.#emitGuiItemEvent('outer.gui.item.removed', entry, {
            descendants_only: descendantsOnly,
        });
        res.json({ ok: true });
    }

    @Post('/move', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        rateLimit: FS_MUTATE_LIMIT,
    })
    async moveEntry(req: Request, res: Response) {
        const actor = this.#requireActor(req);
        const userId = this.#getActorUserId(req);
        const body = asRecord(req.body);
        const sourceRef = this.#extractNodeRef(body.source ?? body);
        const destinationRef = this.#extractNodeRef(body.destination);

        const [source, destinationParent] = await this.#resolvePair(
            sourceRef,
            destinationRef,
        );

        const destinationCheck = isOwnersTrash(source, destinationParent)
            ? null
            : awaitLater(
                  this.#assertAccess(actor, destinationParent.path, 'write'),
              );
        await this.#assertAccess(actor, source.path, 'write');
        await destinationCheck;

        const newName =
            typeof body.new_name === 'string' ? body.new_name : undefined;
        const overwrite = this.#toBoolean(body.overwrite) ?? false;
        // Trash/restore rides on this, as on the legacy route.
        const newMetadata = (body.newMetadata ??
            body.new_metadata ??
            undefined) as Record<string, unknown> | undefined;
        const overwriteTarget = overwrite
            ? await findOverwriteTarget(
                  this.stores.fsEntry,
                  destinationParent,
                  newName ?? source.name,
              )
            : null;
        const moved = await this.services.fs.move(userId, {
            source,
            destinationParent,
            newName,
            overwrite,
            dedupeName:
                this.#toBoolean(body.dedupe_name ?? body.change_name) ?? false,
            newMetadata,
        });
        this.#emitGuiItemEvent(
            'outer.gui.item.moved',
            moved,
            { old_path: source.path },
            replacedByMove(overwriteTarget, moved, newName ?? source.name),
        );
        res.json(toClientEntry(moved));
    }

    @Post('/copy', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        requireCredits: 'storageReserve',
        rateLimit: FS_MUTATE_LIMIT,
    })
    async copyEntry(req: Request, res: Response) {
        const actor = this.#requireActor(req);
        const userId = this.#getActorUserId(req);
        const body = asRecord(req.body);
        const sourceRef = this.#extractNodeRef(body.source ?? body);
        const destinationRef = this.#extractNodeRef(body.destination);

        const [source, destinationParent] = await this.#resolvePair(
            sourceRef,
            destinationRef,
        );

        const destinationCheck = awaitLater(
            this.#assertAccess(actor, destinationParent.path, 'write'),
        );
        await this.#assertAccess(actor, source.path, 'read');
        await destinationCheck;

        const storageAllowanceMax = this.#getStorageAllowanceMaxOverride(req);
        const newName =
            typeof body.new_name === 'string' ? body.new_name : undefined;
        const overwrite = this.#toBoolean(body.overwrite) ?? false;
        const replaced = overwrite
            ? await findOverwriteTarget(
                  this.stores.fsEntry,
                  destinationParent,
                  newName ?? source.name,
              )
            : null;
        const copy = await this.services.fs.copy(userId, {
            source,
            destinationParent,
            newName,
            overwrite,
            dedupeName:
                this.#toBoolean(body.dedupe_name ?? body.change_name) ?? true,
            ...(storageAllowanceMax !== undefined
                ? { storageAllowanceMax }
                : {}),
        });
        this.#emitGuiItemEvent(
            'outer.gui.item.added',
            copy,
            undefined,
            replaced,
        );
        res.json(toClientEntry(copy));
    }

    @Post('/mkshortcut', {
        subdomain: 'api',
        allowAccessToken: true,
        requireVerified: true,
        rateLimit: FS_MUTATE_LIMIT,
    })
    async mkshortcutEntry(req: Request, res: Response) {
        const actor = this.#requireActor(req);
        const userId = this.#getActorUserId(req);
        const body = asRecord(req.body);
        const parentRef = this.#extractNodeRef(body.parent ?? body);
        const targetRef = this.#extractNodeRef(body.target);
        const name = typeof body.name === 'string' ? body.name : '';
        if (!name.trim())
            throw new HttpError(400, 'Missing `name`', {
                legacyCode: 'bad_request',
            });

        const [parent, target] = await this.#resolvePair(parentRef, targetRef);

        const parentCheck = awaitLater(
            this.#assertAccess(actor, parent.path, 'write'),
        );
        await this.#assertAccess(actor, target.path, 'read');
        await parentCheck;

        const shortcut = await this.services.fs.mkshortcut(userId, {
            parent,
            name,
            target,
            dedupeName: this.#toBoolean(body.dedupe_name) ?? true,
        });
        this.#emitGuiItemEvent('outer.gui.item.added', shortcut);
        res.json(toClientEntry(shortcut));
    }

    // -- Read-side helpers -----------------------------------------------

    #requireActor(req: Request): Actor {
        const actor = req.actor;
        if (!actor) {
            throw new HttpError(401, 'Unauthorized', {
                legacyCode: 'unauthorized',
            });
        }
        return actor;
    }

    #isRootPathRef(source: Record<string, unknown>): boolean {
        if (typeof source.path !== 'string') return false;
        if (source.uid !== undefined || source.uuid !== undefined) return false;
        if (source.id !== undefined) return false;
        return source.path.trim() === '/';
    }

    async #resolveEntryForRequest(source: Record<string, unknown>) {
        const username = Context.get('actor')?.user?.username;
        const rawPath =
            typeof source.path === 'string' ? source.path : undefined;
        const ref = {
            path:
                rawPath !== undefined
                    ? await this.#resolveClientPath(rawPath, username)
                    : undefined,
            uid:
                typeof source.uid === 'string'
                    ? source.uid
                    : typeof source.uuid === 'string'
                      ? source.uuid
                      : undefined,
            id:
                typeof source.id === 'number' || typeof source.id === 'string'
                    ? source.id
                    : undefined,
        };
        // The resolved path is the owner's real one, so a miss must not echo it.
        return resolveOrNotFound(this.stores.fsEntry, ref);
    }

    /** Both refs resolved together; the first one's miss is the one reported. */
    async #resolvePair(
        firstRef: Record<string, unknown>,
        secondRef: Record<string, unknown>,
    ): Promise<[FSEntry, FSEntry]> {
        const second = awaitLater(this.#resolveEntryForRequest(secondRef));
        const first = await this.#resolveEntryForRequest(firstRef);
        return [first, await second];
    }

    async #assertCanDedupeCreate(actor: Actor, targetPath: string) {
        const existing = await this.stores.fsEntry.getEntryByPath(targetPath, {
            foldedNames: true,
        });
        if (!existing) return;
        const parent = pathPosix.dirname(targetPath);
        await this.#assertAccess(
            actor,
            parent === '/' ? targetPath : parent,
            'write',
        );
    }

    /** As `#assertAccess`, but for what to include rather than what to serve. */
    async #canAccess(
        actor: Actor,
        path: string | ResourceDescriptor,
        mode: 'see' | 'list' | 'read' | 'write',
    ): Promise<boolean> {
        const acl = this.services.acl;
        return acl.check(
            actor,
            typeof path === 'string' ? acl.fsDescriptor(path) : path,
            mode,
        );
    }

    async #assertAccess(
        actor: Actor,
        path: string | ResourceDescriptor,
        mode: 'see' | 'list' | 'read' | 'write',
    ) {
        await this.services.acl.assertFsAccess(
            actor,
            path,
            mode,
            FS_ROUTE_REFUSAL,
        );
    }

    #toNumberOrUndefined(value: unknown): number | undefined {
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (typeof value === 'string' && value.trim().length > 0) {
            const parsed = Number(value);
            if (Number.isFinite(parsed)) return parsed;
        }
        return undefined;
    }

    // Accepts loose inputs from route bodies. `source`/`destination` fields may
    // arrive as a plain string (= path) or an object of { path | uid | id }.
    #extractNodeRef(value: unknown): Record<string, unknown> {
        if (typeof value === 'string') return { path: value };
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            return value as Record<string, unknown>;
        }
        return {};
    }

    // Fire-and-forget GUI events for single-entry mutations. These feed the
    // desktop cache invalidator and extension listeners (e.g. thumbnails).
    #emitGuiItemEvent(
        eventName: GuiItemEventName,
        entry: FSEntry,
        extra?: Record<string, unknown>,
        replaced?: FSEntry | null,
    ): void {
        void (async () => {
            try {
                await emitGuiItemEvent(
                    this.clients.event,
                    eventName,
                    entry,
                    extra,
                    replaced,
                );
            } catch {
                // ignore — non-critical.
            }
        })();
    }

    #getActorUserId(req: Request): number {
        const candidateUserId = req.actor?.user?.id;
        if (candidateUserId === undefined || candidateUserId === null) {
            throw new HttpError(401, 'Unauthorized', {
                legacyCode: 'unauthorized',
            });
        }

        const userId = Number(candidateUserId);
        if (Number.isNaN(userId)) {
            throw new HttpError(401, 'Unauthorized', {
                legacyCode: 'unauthorized',
            });
        }

        return userId;
    }

    #getActorUsername(req: Request): string {
        const actorUsername = req.actor?.user?.username;
        if (
            typeof actorUsername !== 'string' ||
            actorUsername.trim().length === 0
        ) {
            throw new HttpError(401, 'Unauthorized', {
                legacyCode: 'unauthorized',
            });
        }
        return actorUsername.trim();
    }

    #firstDefined(...values: unknown[]): unknown {
        for (const value of values) {
            if (value !== undefined && value !== null) {
                return value;
            }
        }
        return undefined;
    }

    #toBoolean(value: unknown): boolean | undefined {
        if (typeof value === 'boolean') {
            return value;
        }
        if (typeof value === 'number') {
            if (value > 0) return true;
            if (value === 0) return false;
            return undefined;
        }
        if (typeof value === 'string') {
            const normalizedValue = value.trim().toLowerCase();
            if (['1', 'true', 'yes', 'on'].includes(normalizedValue)) {
                return true;
            }
            if (['0', 'false', 'no', 'off'].includes(normalizedValue)) {
                return false;
            }
        }
        return undefined;
    }

    #toNumber(value: unknown): number | undefined {
        if (value === undefined || value === null || value === '') {
            return undefined;
        }
        const candidate = asNumber(value);
        if (!Number.isFinite(candidate)) {
            return undefined;
        }
        return candidate;
    }

    #resolveWriteFileMetadata(
        fileMetadata: FSEntryWriteInput | undefined,
        fallbackSource?: unknown,
    ): FSEntryWriteInput {
        const metadataRecord = asRecord(fileMetadata);
        const fallbackRecord = asRecord(fallbackSource);

        const normalizedFileMetadata: Record<string, unknown> = {
            ...metadataRecord,
        };
        // Flags are set below once read as booleans; a raw value left here
        // would be stored by its truthiness. An explicit null is kept.
        for (const flag of [
            'overwrite',
            'dedupeName',
            'dedupe_name',
            'createMissingParents',
            'immutable',
            'isPublic',
        ]) {
            if (normalizedFileMetadata[flag] !== null) {
                delete normalizedFileMetadata[flag];
            }
        }

        const path = this.#firstDefined(
            metadataRecord.path,
            fallbackRecord.path,
        );
        if (typeof path === 'string') {
            normalizedFileMetadata.path = path;
        }

        const size = this.#toNumber(
            this.#firstDefined(metadataRecord.size, fallbackRecord.size),
        );
        if (size !== undefined) {
            normalizedFileMetadata.size = size;
        }

        const contentType = this.#firstDefined(
            metadataRecord.contentType,
            metadataRecord.content_type,
            fallbackRecord.contentType,
            fallbackRecord.content_type,
        );
        if (typeof contentType === 'string' && contentType.length > 0) {
            normalizedFileMetadata.contentType = contentType;
        }

        const checksumSha256 = this.#firstDefined(
            metadataRecord.checksumSha256,
            metadataRecord.checksum_sha256,
            fallbackRecord.checksumSha256,
            fallbackRecord.checksum_sha256,
        );
        if (typeof checksumSha256 === 'string' && checksumSha256.length > 0) {
            normalizedFileMetadata.checksumSha256 = checksumSha256;
        }

        const overwrite = this.#toBoolean(
            this.#firstDefined(
                metadataRecord.overwrite,
                fallbackRecord.overwrite,
            ),
        );
        if (overwrite !== undefined) {
            normalizedFileMetadata.overwrite = overwrite;
        }

        const expectedUid = this.#firstDefined(
            metadataRecord.expectedUid,
            fallbackRecord.expectedUid,
        );
        if (expectedUid !== undefined) {
            normalizedFileMetadata.expectedUid = expectedUid;
        }

        const dedupeName = this.#toBoolean(
            this.#firstDefined(
                metadataRecord.dedupeName,
                metadataRecord.dedupe_name,
                fallbackRecord.dedupeName,
                fallbackRecord.dedupe_name,
                fallbackRecord.rename,
                fallbackRecord.change_name,
            ),
        );
        if (dedupeName !== undefined) {
            normalizedFileMetadata.dedupeName = dedupeName;
        }

        const createMissingParents = this.#toBoolean(
            this.#firstDefined(
                metadataRecord.createMissingParents,
                metadataRecord.create_missing_parents,
                metadataRecord.create_missing_ancestors,
                fallbackRecord.createMissingParents,
                fallbackRecord.create_missing_parents,
                fallbackRecord.createMissingAncestors,
                fallbackRecord.create_missing_ancestors,
                fallbackRecord.createFileParent,
                fallbackRecord.create_file_parent,
            ),
        );
        if (createMissingParents !== undefined) {
            normalizedFileMetadata.createMissingParents = createMissingParents;
        }

        const immutable = this.#toBoolean(
            this.#firstDefined(
                metadataRecord.immutable,
                fallbackRecord.immutable,
            ),
        );
        if (immutable !== undefined) {
            normalizedFileMetadata.immutable = immutable;
        }

        const isPublic = this.#toBoolean(
            this.#firstDefined(
                metadataRecord.isPublic,
                metadataRecord.is_public,
                fallbackRecord.isPublic,
                fallbackRecord.is_public,
            ),
        );
        if (isPublic !== undefined) {
            normalizedFileMetadata.isPublic = isPublic;
        }

        const multipartPartSize = this.#toNumber(
            this.#firstDefined(
                metadataRecord.multipartPartSize,
                metadataRecord.multipart_part_size,
                fallbackRecord.multipartPartSize,
                fallbackRecord.multipart_part_size,
            ),
        );
        if (multipartPartSize !== undefined && multipartPartSize > 0) {
            normalizedFileMetadata.multipartPartSize = multipartPartSize;
        }

        const associatedAppId = this.#toNumber(
            this.#firstDefined(
                metadataRecord.associatedAppId,
                metadataRecord.associated_app_id,
                fallbackRecord.associatedAppId,
                fallbackRecord.associated_app_id,
            ),
        );
        if (associatedAppId !== undefined) {
            normalizedFileMetadata.associatedAppId = associatedAppId;
        }

        return normalizedFileMetadata as unknown as FSEntryWriteInput;
    }

    async #resolveAssociatedAppMetadata(
        fileMetadata: FSEntryWriteInput,
        fallbackSource?: unknown,
        appUidLookupCache?: Map<string, Promise<number | null>>,
        actorUserId?: number,
    ): Promise<FSEntryWriteInput> {
        const metadataRecord = asRecord(fileMetadata);
        const fallbackRecord = asRecord(fallbackSource);

        const associatedAppId = this.#toNumber(
            this.#firstDefined(
                metadataRecord.associatedAppId,
                metadataRecord.associated_app_id,
                fallbackRecord.associatedAppId,
                fallbackRecord.associated_app_id,
            ),
        );
        if (associatedAppId !== undefined) {
            return this.#withAssociatedAppId(
                fileMetadata,
                associatedAppId,
                actorUserId,
            );
        }

        const appUid = this.#firstDefined(
            metadataRecord.appUID,
            metadataRecord.appUid,
            metadataRecord.app_uid,
            fallbackRecord.appUID,
            fallbackRecord.appUid,
            fallbackRecord.app_uid,
        );
        if (typeof appUid !== 'string' || appUid.trim().length === 0) {
            return fileMetadata;
        }

        const normalizedAppUid = appUid.trim();
        const lookupPromise = (() => {
            const cachedLookup = appUidLookupCache?.get(normalizedAppUid);
            if (cachedLookup) {
                return cachedLookup;
            }

            const createdLookupPromise = (async () => {
                const app = await this.stores.app.getByUid(normalizedAppUid);
                return this.#toNumber(app?.id) ?? null;
            })();
            appUidLookupCache?.set(normalizedAppUid, createdLookupPromise);
            return createdLookupPromise;
        })();

        const resolvedAppId = await lookupPromise;
        if (resolvedAppId === null) {
            return fileMetadata;
        }
        return this.#withAssociatedAppId(
            fileMetadata,
            resolvedAppId,
            actorUserId,
        );
    }

    /**
     * Bind `associatedAppId` onto the write input only when the actor is
     * entitled to reference that app. `associatedAppId` is client-supplied and
     * never trusted for authz, but it's echoed back in legacy FS responses — so
     * an attacker could plant another tenant's private app id to confirm the
     * row exists (an enumeration oracle) and harvest its metadata. Allow
     * binding to public apps (their existence isn't secret) or to apps the
     * actor owns; drop the association otherwise so the file simply carries no
     * associated app.
     *
     * `#resolveWriteFileMetadata` has already copied the raw client value onto
     * `fileMetadata`, so a dropped association must be actively stripped — not
     * merely left unset.
     */
    async #withAssociatedAppId(
        fileMetadata: FSEntryWriteInput,
        appId: number,
        actorUserId?: number,
    ): Promise<FSEntryWriteInput> {
        const app = await this.stores.app.getById(appId);
        const isPrivate =
            !!app && (Boolean(app.is_private) || Boolean(app.protected));
        const isOwner =
            actorUserId !== undefined &&
            this.#toNumber(app?.owner_user_id) === actorUserId;
        if (!app || (isPrivate && !isOwner)) {
            const { associatedAppId: _dropped, ...rest } =
                fileMetadata as unknown as Record<string, unknown>;
            return rest as unknown as FSEntryWriteInput;
        }
        return {
            ...fileMetadata,
            associatedAppId: appId,
        };
    }

    #getStorageAllowanceMaxOverride(req: Request): number | undefined {
        return storageAllowanceMaxOf(req.actor);
    }

    /**
     * `#normalizePath`, plus turning a masked share path back into the owner's
     * real one. Every client-authored path goes through here.
     */
    async #resolveClientPath(path: string, username?: string): Promise<string> {
        return resolveSharePath(
            this.stores.fsEntry,
            Context.get('actor'),
            this.#normalizePath(path, username),
        );
    }

    #normalizePath(path: string, username?: string): string {
        return normalizeAbsolutePath(expandTildePath(path, username));
    }

    #expandFileMetadataPath(
        req: Request,
        fileMetadata: FSEntryWriteInput | undefined,
        fallbackSource?: unknown,
    ): FSEntryWriteInput {
        const resolvedFileMetadata = this.#resolveWriteFileMetadata(
            fileMetadata,
            fallbackSource,
        );
        if (typeof resolvedFileMetadata.path !== 'string') {
            throw new HttpError(400, 'Missing path', {
                legacyCode: 'bad_request',
            });
        }

        return {
            ...resolvedFileMetadata,
            path: this.#normalizePath(
                resolvedFileMetadata.path,
                this.#getActorUsername(req),
            ),
        };
    }

    /** As above, plus turning a masked share path into the owner's real one. */
    async #normalizeFileMetadataPath(
        req: Request,
        fileMetadata: FSEntryWriteInput | undefined,
        fallbackSource?: unknown,
    ): Promise<FSEntryWriteInput> {
        const expanded = this.#expandFileMetadataPath(
            req,
            fileMetadata,
            fallbackSource,
        );
        return { ...expanded, path: await this.#unmaskPath(expanded.path) };
    }

    /** The un-masking half, for callers that already expanded the path. */
    async #unmaskPath(path: string): Promise<string> {
        return resolveSharePath(
            this.stores.fsEntry,
            Context.get('actor'),
            path,
        );
    }

    #extractGuiMetadata(
        input: unknown,
        fallback: WriteGuiMetadata | undefined,
    ): WriteGuiMetadata | undefined {
        const source =
            input && typeof input === 'object'
                ? (input as Record<string, unknown>)
                : {};
        const guiMetadata: WriteGuiMetadata = {
            originalClientSocketId:
                typeof source.originalClientSocketId === 'string'
                    ? source.originalClientSocketId
                    : typeof source.original_client_socket_id === 'string'
                      ? source.original_client_socket_id
                      : fallback?.originalClientSocketId,
            socketId:
                typeof source.socketId === 'string'
                    ? source.socketId
                    : typeof source.socket_id === 'string'
                      ? source.socket_id
                      : fallback?.socketId,
            operationId:
                typeof source.operationId === 'string'
                    ? source.operationId
                    : typeof source.operation_id === 'string'
                      ? source.operation_id
                      : fallback?.operationId,
            itemUploadId:
                typeof source.itemUploadId === 'string'
                    ? source.itemUploadId
                    : typeof source.item_upload_id === 'string'
                      ? source.item_upload_id
                      : fallback?.itemUploadId,
        };

        if (
            !guiMetadata.originalClientSocketId &&
            !guiMetadata.socketId &&
            !guiMetadata.operationId &&
            !guiMetadata.itemUploadId
        ) {
            return undefined;
        }
        return guiMetadata;
    }

    #assertBatchItemCount(items: unknown): void {
        if (Array.isArray(items) && items.length > FS_BATCH_WRITE_MAX_ITEMS) {
            throw new HttpError(
                400,
                `Too many items in one request (max ${FS_BATCH_WRITE_MAX_ITEMS})`,
                { legacyCode: 'bad_request' },
            );
        }
    }

    /**
     * The write handlers build on `req.body` being an object. A request whose
     * body never parsed leaves it undefined, and the first field read after
     * that is a 500 where the request deserves a 400.
     */
    #requireObjectBody<T>(body: T | undefined): T {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new HttpError(400, 'A request body is required', {
                legacyCode: 'bad_request',
            });
        }
        return body;
    }

    #withGuiMetadata<T extends { guiMetadata?: WriteGuiMetadata }>(
        value: T,
        fallbackSource: unknown,
    ): T {
        const guiMetadata = this.#extractGuiMetadata(
            value,
            this.#extractGuiMetadata(fallbackSource, undefined),
        );
        if (!guiMetadata) {
            return value;
        }
        return {
            ...value,
            guiMetadata,
        };
    }

    async #assertWriteAccess(
        req: Request,
        fileMetadata: FSEntryWriteInput | undefined,
        options?: {
            pathAlreadyNormalized?: boolean;
        },
    ): Promise<void> {
        const actor = req.actor;
        if (!actor) {
            throw new HttpError(401, 'Unauthorized', {
                legacyCode: 'unauthorized',
            });
        }
        const normalizedFileMetadata = options?.pathAlreadyNormalized
            ? fileMetadata
            : await this.#normalizeFileMetadataPath(req, fileMetadata);
        if (!normalizedFileMetadata) {
            throw new HttpError(400, 'Missing path', {
                legacyCode: 'bad_request',
            });
        }

        const targetPath = normalizedFileMetadata.path;
        if (targetPath === '/') {
            throw new HttpError(400, 'Cannot write to root path', {
                legacyCode: 'cannot_write_to_root',
            });
        }
        const parentPath = pathPosix.dirname(targetPath);
        if (parentPath === '/') {
            throw new HttpError(400, 'Cannot write to root path', {
                legacyCode: 'cannot_write_to_root',
            });
        }

        let pathToCheck = parentPath;
        if (
            Boolean(normalizedFileMetadata.overwrite) &&
            (await this.stores.fsEntry.getEntryByPath(targetPath))
        ) {
            pathToCheck = targetPath;
        }

        await this.services.acl.assertFsAccess(
            actor,
            pathToCheck,
            'write',
            FS_ROUTE_REFUSAL,
        );
    }

    async #assertBatchWriteAccess(
        req: Request,
        fileMetadataItems: Array<FSEntryWriteInput | undefined>,
        options?: {
            pathAlreadyNormalized?: boolean;
            concurrency?: number;
        },
    ): Promise<void> {
        await runWithConcurrencyLimit(
            fileMetadataItems,
            options?.concurrency ?? DEFAULT_BATCH_ACL_CHECK_CONCURRENCY,
            async (fileMetadata) => {
                await this.#assertWriteAccess(req, fileMetadata, {
                    pathAlreadyNormalized: options?.pathAlreadyNormalized,
                });
            },
        );
    }

    /**
     * An upload session stays usable for as long as it lives, so the access
     * `startWrite` checked has to be re-checked against the session's recorded
     * target every time the caller signs more parts or completes the upload —
     * otherwise a revoked sharee still lands bytes in the owner's tree.
     *
     * Returns the sessions it checked, in request order, for signing to reuse;
     * undefined when any id was left to the service to read and reject.
     * Completion reads its own, so a session settled during this check still
     * gets a 409.
     */
    async #assertUploadSessionWriteAccess(
        req: Request,
        userId: number,
        uploadIds: Array<string | undefined>,
    ): Promise<PendingUploadSession[] | undefined> {
        // A malformed id is left to the service, which owns that error shape.
        const knownUploadIds = uploadIds.filter(
            (uploadId): uploadId is string =>
                typeof uploadId === 'string' && uploadId.length > 0,
        );
        if (knownUploadIds.length === 0) {
            return undefined;
        }
        const sessions = await this.services.fs.getUploadSessions(
            userId,
            knownUploadIds,
        );
        await this.#assertBatchWriteAccess(
            req,
            sessions.map((session) => ({
                path: session.targetPath,
                size: session.size,
                overwrite: Boolean(session.overwriteTargetUid),
            })),
            { pathAlreadyNormalized: true },
        );
        return knownUploadIds.length === uploadIds.length
            ? sessions
            : undefined;
    }

    #toEventGuiMetadata(
        guiMetadata: WriteGuiMetadata | undefined,
        includeOriginalClientSocketId = true,
    ): Record<string, unknown> {
        if (!guiMetadata) {
            return {};
        }

        return {
            ...(includeOriginalClientSocketId &&
            guiMetadata.originalClientSocketId
                ? {
                      original_client_socket_id:
                          guiMetadata.originalClientSocketId,
                  }
                : {}),
            ...(guiMetadata.socketId
                ? { socket_id: guiMetadata.socketId }
                : {}),
            ...(guiMetadata.operationId
                ? { operation_id: guiMetadata.operationId }
                : {}),
            ...(guiMetadata.itemUploadId
                ? { item_upload_id: guiMetadata.itemUploadId }
                : {}),
        };
    }

    async #emitGuiWriteEvent(
        eventName: 'outer.gui.item.added' | 'outer.gui.item.updated',
        fsEntry: FSEntry,
        guiMetadata: WriteGuiMetadata | undefined,
    ): Promise<void> {
        await emitGuiItemEvent(
            this.clients.event,
            eventName,
            fsEntry,
            this.#toEventGuiMetadata(guiMetadata),
        );
    }

    async #emitGuiPendingWriteEvent(
        userId: number,
        requestBody: SignedWriteRequest,
        response: SignedWriteResponse,
    ): Promise<void> {
        const normalizedPath = await this.#resolveClientPath(
            requestBody.fileMetadata.path,
        );
        // This goes to the *acting* user, not the owner, so a recipient writing
        // into a shared folder would otherwise be handed the owner's real path
        // — the one thing the masking exists to withhold. There is no row yet,
        // so the mask is built from the path the caller already named.
        const publishedPath = maskPathForRequest(normalizedPath);
        const pendingResponse = {
            id: response.entryUid,
            uid: response.entryUid,
            uuid: response.entryUid,
            path: publishedPath,
            name: pathPosix.basename(normalizedPath),
            is_dir: false,
            content_type: response.contentType,
            size: Number(requestBody.fileMetadata.size),
            upload_id: response.sessionId,
            pending_upload: true,
            status: 'pending',
            ...this.#toEventGuiMetadata(requestBody.guiMetadata),
            from_new_service: true,
        };
        await this.clients.event.emit(
            'outer.gui.item.pending',
            {
                user_id_list: [userId],
                response: pendingResponse,
            },
            {},
        );
    }

    #isAppDataPath(targetPath: string): boolean {
        const pathParts = targetPath.split('/').filter(Boolean);
        return pathParts.length >= 2 && pathParts[1] === 'AppData';
    }

    /** The thumbnail a write should store on `fsEntry`, or null for none. */
    async #thumbnailToStore(
        fsEntry: FSEntry,
        requestedThumbnail: string | null | undefined,
        sessionKey?: string,
    ): Promise<string | null> {
        if (!requestedThumbnail || this.#isAppDataPath(fsEntry.path)) {
            return null;
        }
        if (isOversizedThumbnail(requestedThumbnail)) {
            return null;
        }

        const thumbnailPayload = {
            url: requestedThumbnail,
            uuid: fsEntry.uuid,
            ...(sessionKey ? { sessionKey } : {}),
        };
        // emitAndWait — the thumbnails extension may rewrite `url` from a
        // data URL to an `s3://` pointer bound to `uuid`, or drop a pointer
        // not minted for it; plain `emit` races with the DB update below.
        await this.clients.event.emitAndWait(
            'thumbnail.created',
            thumbnailPayload,
            {},
        );
        const finalThumbnail =
            typeof thumbnailPayload.url === 'string' &&
            thumbnailPayload.url.length > 0
                ? thumbnailPayload.url
                : null;

        if (finalThumbnail === fsEntry.thumbnail) {
            return null;
        }
        return finalThumbnail;
    }

    #toThumbnailPrepareItem(
        requestBody: SignedWriteRequest,
        index: number,
    ): ThumbnailUploadPrepareItem | null {
        if (requestBody.directory) {
            return null;
        }

        const thumbnailMetadata = requestBody.thumbnailMetadata;
        if (!thumbnailMetadata) {
            return null;
        }

        const contentType =
            typeof thumbnailMetadata.contentType === 'string'
                ? thumbnailMetadata.contentType.trim()
                : '';
        if (!contentType) {
            throw new HttpError(
                400,
                'thumbnailMetadata.contentType is required for signed thumbnail upload',
                { legacyCode: 'bad_request' },
            );
        }

        if (thumbnailMetadata.size === undefined) {
            return null;
        }

        const size = asNumber(thumbnailMetadata.size);
        if (!Number.isFinite(size) || size < 0) {
            throw new HttpError(
                400,
                'thumbnailMetadata.size must be a non-negative number',
                { legacyCode: 'bad_request' },
            );
        }
        if (size > MAX_THUMBNAIL_BYTES) {
            return null;
        }

        return { index, contentType, size } as ThumbnailUploadPrepareItem;
    }

    async #attachSignedThumbnailUploadTargets(
        requests: SignedWriteRequest[],
        responses: SignedWriteResponse[],
    ): Promise<void> {
        const prepareItems = requests
            .map((requestBody, index) =>
                this.#toThumbnailPrepareItem(requestBody, index),
            )
            .filter((item): item is ThumbnailUploadPrepareItem =>
                Boolean(item),
            );
        if (prepareItems.length === 0) {
            return;
        }

        const payload: ThumbnailUploadPreparePayload = {
            items: prepareItems.map(
                (item): ThumbnailUploadPrepareItem =>
                    ({
                        index: item.index,
                        contentType: item.contentType,
                        ...(item.size !== undefined ? { size: item.size } : {}),
                        // The entry it lands on and the session completing
                        // it; the thumbnail key is bound to both.
                        item_uid: responses[item.index]?.entryUid ?? '',
                        sessionKey: responses[item.index]?.objectKey ?? '',
                    }) as ThumbnailUploadPrepareItem,
            ),
        };
        // emitAndWait — listeners populate `uploadUrl` / `thumbnailUrl` on
        // each item; plain `emit` returns before the extension runs and we'd
        // read the payload back empty.
        await this.clients.event.emitAndWait(
            'thumbnail.upload.prepare',
            payload,
            {},
        );

        for (const item of payload.items) {
            const response = responses[item.index];
            if (!response) {
                throw new HttpError(
                    500,
                    'Failed to resolve signed thumbnail response target',
                    { legacyCode: 'internal_error' },
                );
            }
            if (
                typeof item.uploadUrl !== 'string' ||
                item.uploadUrl.length === 0
            ) {
                continue;
            }
            if (
                typeof item.thumbnailUrl !== 'string' ||
                item.thumbnailUrl.length === 0
            ) {
                continue;
            }

            response.thumbnailUploadUrl = item.uploadUrl;
            response.thumbnailUrl = item.thumbnailUrl;
        }
    }

    #assertNoInlineSignedThumbnailData(
        thumbnailData: string | undefined,
    ): void {
        if (typeof thumbnailData !== 'string') {
            return;
        }
        if (thumbnailData.startsWith('data:')) {
            throw new HttpError(
                400,
                'Signed write completion does not accept inline thumbnail data. Upload thumbnail to signed URL and provide thumbnail URL.',
                { legacyCode: 'bad_request' },
            );
        }
    }

    #isMultipartRequest(req: Request): boolean {
        const contentType = req.headers['content-type'];
        if (typeof contentType !== 'string') {
            return false;
        }
        return contentType.includes('multipart/form-data');
    }

    #resolveBatchWriteRequestMode(req: Request): 'multipart' | 'json' {
        if (this.#isMultipartRequest(req)) {
            return 'multipart';
        }

        const contentTypeHeader = req.headers['content-type'];
        const contentType =
            typeof contentTypeHeader === 'string'
                ? contentTypeHeader.toLowerCase()
                : '';

        if (
            contentType.includes('application/json') ||
            contentType.startsWith('text/plain;actually=json')
        ) {
            return 'json';
        }

        throw new HttpError(
            415,
            'Unsupported content type for batchWrite. Use multipart/form-data or application/json.',
            { legacyCode: 'bad_request' },
        );
    }

    async #runNonCritical(
        work: () => Promise<void>,
        operationName: string,
    ): Promise<void> {
        try {
            await work();
        } catch (error) {
            console.error(
                `prodfsv2 non-critical operation failed: ${operationName}`,
                error,
            );
        }
    }

    async #createUploadTracker(
        userId: number,
        itemUid: string,
        itemPath: string,
        expectedSize: number,
        guiMetadata: WriteGuiMetadata | undefined,
    ): Promise<UploadProgressTrackerLike> {
        const uploadTracker = new UploadProgressTracker();
        uploadTracker.setTotal(Math.max(0, expectedSize));

        const context = Context.current();
        if (!context) {
            return uploadTracker;
        }

        await this.clients.event.emit(
            'fs.storage.upload-progress',
            {
                upload_tracker: uploadTracker,
                context,
                meta: {
                    user_id: userId,
                    userId: userId,
                    item_uid: itemUid,
                    // Progress is reported to the acting user, who is not the
                    // owner when the write lands in a shared folder — publish
                    // the path in the form they addressed it by.
                    item_path: maskPathForRequest(itemPath),
                    ...this.#toEventGuiMetadata(guiMetadata),
                },
            },
            {},
        );
        return uploadTracker;
    }

    async #emitWriteHashEvent(
        contentHashSha256: string | null | undefined,
        entryUuid: string,
    ): Promise<void> {
        if (!contentHashSha256) {
            return;
        }
        await this.clients.event.emit(
            'outer.fs.write-hash',
            {
                hash: contentHashSha256,
                uuid: entryUuid,
            },
            {},
        );
    }

    async #applyWriteResponseSideEffects(
        userId: number,
        response: WriteResponse,
        guiMetadata: WriteGuiMetadata | undefined,
    ): Promise<WriteResponse> {
        const [result] = await this.#applyWriteResponsesSideEffects(
            userId,
            [{ response, guiMetadata }],
            1,
        );
        return result ?? response;
    }

    /**
     * Each write's hash event, thumbnail and GUI event. Thumbnails are vetted
     * `concurrency` writes at a time, then the caller's own go to the store in
     * one update; a write into someone else's folder is updated alone.
     */
    async #applyWriteResponsesSideEffects(
        userId: number,
        writes: Array<{
            response: WriteResponse;
            guiMetadata: WriteGuiMetadata | undefined;
        }>,
        concurrency: number,
    ): Promise<WriteResponse[]> {
        type Write = (typeof writes)[number];
        const results: WriteResponse[] = new Array(writes.length);
        const finish = async (
            index: number,
            { response, guiMetadata }: Write,
            fsEntry: FSEntry,
            hashEventPromise: Promise<void>,
        ) => {
            await this.#runNonCritical(async () => {
                await this.#emitGuiWriteEvent(
                    response.wasOverwrite
                        ? 'outer.gui.item.updated'
                        : 'outer.gui.item.added',
                    fsEntry,
                    guiMetadata,
                );
            }, 'emitGuiWriteEvent');
            await hashEventPromise;
            results[index] = { ...response, fsEntry };
        };

        const toStore: Array<{
            index: number;
            write: Write;
            thumbnail: string;
            hashEventPromise: Promise<void>;
        }> = [];
        await runWithConcurrencyLimit(
            writes,
            concurrency,
            async (write, index) => {
                const { fsEntry, contentHashSha256, requestedThumbnail } =
                    write.response;
                const hashEventPromise = this.#runNonCritical(async () => {
                    await this.#emitWriteHashEvent(
                        contentHashSha256,
                        fsEntry.uuid,
                    );
                }, 'emitWriteHashEvent');
                let thumbnail = null as string | null;
                await this.#runNonCritical(async () => {
                    thumbnail = await this.#thumbnailToStore(
                        fsEntry,
                        requestedThumbnail,
                        write.response.thumbnailSessionKey,
                    );
                }, 'applyThumbnailAfterWrite');
                if (thumbnail === null) {
                    await finish(index, write, fsEntry, hashEventPromise);
                    return;
                }
                toStore.push({ index, write, thumbnail, hashEventPromise });
            },
        );
        if (toStore.length === 0) return results;

        // The update is scoped to the caller's rows, so batching anyone else's
        // would only fail the batch.
        const own = toStore.filter(
            ({ write }) => write.response.fsEntry.userId === userId,
        );
        const groups = [
            own,
            ...toStore
                .filter(({ write }) => write.response.fsEntry.userId !== userId)
                .map((item) => [item]),
        ].filter((group) => group.length > 0);
        const stored = new Map<number, PromiseSettledResult<FSEntry>>();
        await runWithConcurrencyLimit(groups, concurrency, async (group) => {
            let outcomes: PromiseSettledResult<FSEntry>[];
            try {
                outcomes = await this.services.fs.updateEntryThumbnails(
                    userId,
                    group.map(({ write, thumbnail }) => ({
                        uuid: write.response.fsEntry.uuid,
                        thumbnail,
                    })),
                );
            } catch (error) {
                outcomes = group.map(() => ({
                    status: 'rejected',
                    reason: error,
                }));
            }
            group.forEach(({ index }, i) => {
                const outcome = outcomes[i];
                if (outcome) stored.set(index, outcome);
            });
        });

        await runWithConcurrencyLimit(
            toStore,
            concurrency,
            async ({ index, write, hashEventPromise }) => {
                let fsEntry = write.response.fsEntry;
                await this.#runNonCritical(async () => {
                    const outcome = stored.get(index);
                    if (outcome?.status === 'rejected') throw outcome.reason;
                    if (outcome) fsEntry = outcome.value;
                }, 'applyThumbnailAfterWrite');
                await finish(index, write, fsEntry, hashEventPromise);
            },
        );
        return results;
    }

    #shouldIgnoreUploadPath(targetPath: string): boolean {
        return pathPosix.basename(targetPath).toLowerCase() === '.ds_store';
    }

    #parseBatchWriteManifest(
        manifestRaw: string,
        fallbackGuiMetadata: WriteGuiMetadata | undefined,
    ): ParsedMultipartBatchManifest {
        let parsedManifest: unknown;
        try {
            parsedManifest = JSON.parse(manifestRaw);
        } catch {
            throw new HttpError(400, 'Batch write manifest is not valid JSON', {
                legacyCode: 'bad_request',
            });
        }

        const manifest: BatchWriteManifest = Array.isArray(parsedManifest)
            ? { items: parsedManifest as BatchWriteManifestItem[] }
            : (parsedManifest as BatchWriteManifest);

        if (
            !manifest ||
            !Array.isArray(manifest.items) ||
            manifest.items.length === 0
        ) {
            throw new HttpError(
                400,
                'Batch write manifest must include a non-empty items array',
                { legacyCode: 'bad_request' },
            );
        }
        this.#assertBatchItemCount(manifest.items);

        const manifestGuiMetadata = this.#extractGuiMetadata(
            manifest,
            fallbackGuiMetadata,
        );
        const normalizedItems = manifest.items.map((item, orderIndex) => {
            if (!item || typeof item !== 'object') {
                throw new HttpError(
                    400,
                    `Batch write manifest item at position ${orderIndex} is invalid`,
                    { legacyCode: 'bad_request' },
                );
            }

            const candidateIndex =
                (item as { index?: number | string }).index ?? orderIndex;
            const index = Number(candidateIndex);
            if (!Number.isInteger(index) || index < 0) {
                throw new HttpError(
                    400,
                    `Batch write manifest item index is invalid at position ${orderIndex}`,
                    { legacyCode: 'bad_request' },
                );
            }

            if (!item.fileMetadata || typeof item.fileMetadata !== 'object') {
                throw new HttpError(
                    400,
                    `Batch write manifest item ${index} is missing fileMetadata`,
                    { legacyCode: 'bad_request' },
                );
            }

            return {
                index,
                fileMetadata: item.fileMetadata,
                thumbnailData:
                    typeof item.thumbnailData === 'string'
                        ? item.thumbnailData
                        : undefined,
                guiMetadata: this.#extractGuiMetadata(
                    item,
                    manifestGuiMetadata,
                ),
            };
        });

        const seenIndexes = new Set<number>();
        const fieldIndexMap = new Map<string, number>();
        for (const item of normalizedItems) {
            if (seenIndexes.has(item.index)) {
                throw new HttpError(
                    409,
                    `Batch write manifest has duplicate index ${item.index}`,
                    { legacyCode: 'conflict' },
                );
            }
            seenIndexes.add(item.index);
            fieldIndexMap.set(String(item.index), item.index);
            fieldIndexMap.set(`file-${item.index}`, item.index);
            fieldIndexMap.set(`files[${item.index}]`, item.index);
        }

        return {
            items: normalizedItems,
            guiMetadata: manifestGuiMetadata,
            fieldIndexMap,
            ignoredItemIndexes: new Set<number>(),
        };
    }

    #resolveMultipartFileIndex(
        fieldName: string,
        fileOrderIndex: number,
        manifest: ParsedMultipartBatchManifest,
    ): number {
        const directMatch = manifest.fieldIndexMap.get(fieldName);
        if (directMatch !== undefined) {
            return directMatch;
        }

        if (/^\d+$/.test(fieldName)) {
            const parsedIndex = Number(fieldName);
            if (manifest.fieldIndexMap.get(String(parsedIndex)) !== undefined) {
                return parsedIndex;
            }
        }

        const fallbackItem = manifest.items[fileOrderIndex];
        if (fallbackItem) {
            return fallbackItem.index;
        }

        throw new HttpError(
            400,
            `Batch write file part "${fieldName}" does not map to manifest metadata`,
            { legacyCode: 'bad_request' },
        );
    }
}
