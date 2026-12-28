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

import type { S3Client as AwsS3Client } from '@aws-sdk/client-s3';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { PuterServer } from '../../server.js';

interface StoredVersion {
    id: string;
    body: Buffer | null;
    contentType?: string;
    metadata?: Record<string, string>;
    modified: Date;
    storageClass: string;
    restore?: { inProgress: boolean };
}

type Input = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const s3Error = (name: string, status: number, head: boolean) =>
    Object.assign(new Error(name), {
        // A HEAD response has no body to name the error in.
        ...(head
            ? { name: status === 404 ? 'NotFound' : 'Unknown' }
            : { name }),
        ...(head ? {} : { Code: name }),
        $metadata: { httpStatusCode: status },
    });

const toBuffer = async (body: unknown): Promise<Buffer> => {
    if (body === undefined || body === null) return Buffer.alloc(0);
    if (!(body instanceof Readable)) return Buffer.from(body as Uint8Array);
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
};

/**
 * An in-memory bucket that keeps versions, which the test server's own object
 * store doesn't. `install` puts it in front of the server's client, so
 * everything above the SDK call runs for real.
 */
export class VersionedS3 {
    /** As a bucket reports it. Undefined is one that never kept versions. */
    versioning: 'Enabled' | 'Suspended' | undefined = 'Enabled';
    /** Versions per listing page. */
    maxKeys = 1000;
    /** Told the name of each command sent. */
    onSend?: (name: string) => void;
    readonly objects = new Map<string, StoredVersion[]>();
    readonly #parts = new Map<string, Map<number, Buffer>>();
    #uninstall = () => {};

    install(server: PuterServer): this {
        const s3 = server.clients.s3 as unknown as {
            get: (region?: string) => AwsS3Client;
        };
        const real = s3.get;
        const send = async (command: {
            constructor: { name: string };
            input: Input;
        }) => this.#send(command.constructor.name, command.input);
        // Still the real client, which presigning needs.
        s3.get = (region) =>
            Object.create(real.call(s3, region), { send: { value: send } });
        this.#uninstall = () => {
            s3.get = real;
        };
        return this;
    }

    uninstall(): void {
        this.#uninstall();
    }

    /** What a browser does with a presigned URL. Returns the ETag. */
    async putPresigned(url: string, body: string): Promise<string> {
        const { pathname, searchParams } = new URL(url);
        const key = decodeURIComponent(pathname.split('/').slice(2).join('/'));
        const uploadId = searchParams.get('uploadId');
        if (uploadId) {
            return this.#putPart(
                uploadId,
                Number(searchParams.get('partNumber')),
                Buffer.from(body),
            );
        }
        this.#store(key, Buffer.from(body), 'text/plain');
        return '"etag"';
    }

    /** Newest first. */
    versionsOf(key: string): StoredVersion[] {
        return [...(this.objects.get(key) ?? [])].reverse();
    }

    #store(
        key: string,
        body: Buffer | null,
        contentType?: string,
        metadata?: Record<string, string>,
    ): string | undefined {
        const id = this.versioning === 'Enabled' ? randomUUID() : 'null';
        const versions = (this.objects.get(key) ?? []).filter(
            (version) => version.id !== id,
        );
        versions.push({
            id,
            body,
            contentType,
            metadata,
            modified: new Date(),
            storageClass: 'STANDARD',
        });
        this.objects.set(key, versions);
        return this.versioning ? id : undefined;
    }

    #drop(key: string, versionId: string): void {
        const kept = (this.objects.get(key) ?? []).filter(
            ({ id }) => id !== versionId,
        );
        if (kept.length > 0) this.objects.set(key, kept);
        else this.objects.delete(key);
    }

    #find(key: string, versionId: string | undefined, head = false) {
        const versions = this.objects.get(key) ?? [];
        if (versionId === undefined) {
            const live = versions.at(-1);
            if (!live?.body) throw s3Error('NoSuchKey', 404, head);
            return { ...live, body: live.body };
        }
        if (!/^(null|[0-9a-f-]{36})$/.test(versionId)) {
            throw s3Error('InvalidArgument', 400, head);
        }
        const found = versions.find(({ id }) => id === versionId);
        if (!found) throw s3Error('NoSuchVersion', 404, head);
        if (!found.body) throw s3Error('MethodNotAllowed', 405, head);
        return { ...found, body: found.body };
    }

    #readable(key: string, versionId: string | undefined) {
        const found = this.#find(key, versionId);
        if (
            found.storageClass === 'GLACIER' &&
            found.restore?.inProgress !== false
        ) {
            throw s3Error('InvalidObjectState', 403, false);
        }
        return found;
    }

    #copySource(input: Input) {
        const [path, query] = String(input.CopySource).split('?');
        const key = decodeURIComponent(path!.split('/').slice(1).join('/'));
        const versionId = new URLSearchParams(query).get('versionId');
        return this.#readable(key, versionId ?? undefined);
    }

    #putPart(uploadId: string, partNumber: number, body: Buffer): string {
        const parts = this.#parts.get(uploadId);
        if (!parts) throw s3Error('NoSuchUpload', 404, false);
        parts.set(partNumber, body);
        return `"${createHash('md5').update(body).digest('hex')}"`;
    }

    async #send(name: string, input: Input): Promise<unknown> {
        this.onSend?.(name);
        const key = String(input.Key);
        switch (name) {
            case 'PutObjectCommand':
                return {
                    VersionId: this.#store(
                        key,
                        await toBuffer(input.Body),
                        input.ContentType,
                    ),
                };
            case 'CopyObjectCommand': {
                const source = this.#copySource(input);
                const { contentType, metadata } =
                    input.MetadataDirective === 'REPLACE'
                        ? {
                              contentType: input.ContentType,
                              metadata: input.Metadata,
                          }
                        : source;
                return {
                    VersionId: this.#store(
                        key,
                        source.body,
                        contentType,
                        metadata,
                    ),
                };
            }
            case 'CreateMultipartUploadCommand': {
                const uploadId = randomUUID();
                this.#parts.set(uploadId, new Map());
                return { UploadId: uploadId };
            }
            case 'UploadPartCommand':
                return {
                    ETag: this.#putPart(
                        input.UploadId,
                        input.PartNumber,
                        await toBuffer(input.Body),
                    ),
                };
            case 'UploadPartCopyCommand': {
                const [from, to] = /(\d+)-(\d+)/
                    .exec(input.CopySourceRange)!
                    .slice(1)
                    .map(Number);
                return {
                    CopyPartResult: {
                        ETag: this.#putPart(
                            input.UploadId,
                            input.PartNumber,
                            this.#copySource(input).body.subarray(
                                from,
                                to! + 1,
                            ),
                        ),
                    },
                };
            }
            case 'CompleteMultipartUploadCommand': {
                const parts = this.#parts.get(input.UploadId)!;
                this.#parts.delete(input.UploadId);
                return {
                    VersionId: this.#store(
                        key,
                        Buffer.concat(
                            [...parts]
                                .sort(([a], [b]) => a - b)
                                .map(([, b]) => b),
                        ),
                    ),
                };
            }
            case 'AbortMultipartUploadCommand':
                if (!this.#parts.delete(input.UploadId)) {
                    throw s3Error('NoSuchUpload', 404, false);
                }
                return {};
            case 'HeadObjectCommand': {
                const found = this.#find(key, input.VersionId, true);
                return {
                    ContentLength: found.body.length,
                    ContentType: found.contentType,
                    Metadata: found.metadata,
                    StorageClass:
                        found.storageClass === 'STANDARD'
                            ? undefined
                            : found.storageClass,
                    Restore:
                        found.restore &&
                        `ongoing-request="${found.restore.inProgress}"`,
                    ...(this.versioning ? { VersionId: found.id } : {}),
                };
            }
            case 'GetObjectCommand': {
                const found = this.#readable(key, input.VersionId);
                const range = /bytes=(\d+)-(\d*)/.exec(input.Range ?? '');
                const total = found.body.length;
                const from = range ? Number(range[1]) : 0;
                if (range && from >= total) {
                    throw s3Error('InvalidRange', 416, false);
                }
                const to = range?.[2] ? Number(range[2]) : total - 1;
                const body = found.body.subarray(from, to + 1);
                return {
                    Body: Readable.from([body]),
                    ContentLength: body.length,
                    ContentType: found.contentType,
                    ...(range
                        ? { ContentRange: `bytes ${from}-${to}/${total}` }
                        : {}),
                    LastModified: found.modified,
                };
            }
            case 'DeleteObjectCommand':
                if (input.VersionId) this.#drop(key, input.VersionId);
                else if (this.versioning) this.#store(key, null);
                else this.objects.delete(key);
                return {};
            case 'DeleteObjectsCommand':
                for (const { Key } of input.Delete.Objects) {
                    if (this.versioning) this.#store(Key, null);
                    else this.objects.delete(Key);
                }
                return {};
            case 'GetBucketVersioningCommand':
                return { Status: this.versioning };
            case 'ListObjectVersionsCommand':
                return this.#list(input);
            default:
                return {};
        }
    }

    /** Keys in order, each one's versions newest first, as S3 lists them. */
    #list(input: Input) {
        const all = [...this.objects.keys()]
            .filter((key) => key.startsWith(input.Prefix))
            .sort()
            .flatMap((key) =>
                this.versionsOf(key).map((version, i) => ({
                    key,
                    version,
                    isLatest: i === 0,
                })),
            );
        const start = input.VersionIdMarker
            ? all.findIndex(
                  ({ key, version }) =>
                      key === input.KeyMarker &&
                      version.id === input.VersionIdMarker,
              ) + 1
            : 0;
        const most = Math.min(this.maxKeys, input.MaxKeys ?? Infinity);
        const page = all.slice(start, start + most);
        const truncated = start + page.length < all.length;
        const last = page.at(-1);
        return {
            Versions: page
                .filter(({ version }) => version.body)
                .map(({ key, version, isLatest }) => ({
                    Key: key,
                    VersionId: version.id,
                    IsLatest: isLatest,
                    Size: version.body!.length,
                    LastModified: version.modified,
                    StorageClass: version.storageClass,
                    RestoreStatus: version.restore && {
                        IsRestoreInProgress: version.restore.inProgress,
                        RestoreExpiryDate: version.restore.inProgress
                            ? undefined
                            : new Date(Date.now() + 86_400_000),
                    },
                })),
            DeleteMarkers: page
                .filter(({ version }) => !version.body)
                .map(({ key, version }) => ({
                    Key: key,
                    VersionId: version.id,
                })),
            IsTruncated: truncated,
            ...(truncated
                ? {
                      NextKeyMarker: last?.key,
                      NextVersionIdMarker: last?.version.id,
                  }
                : {}),
        };
    }
}
