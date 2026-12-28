/**
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify it under the
 * terms of the GNU Affero General Public License as published by the Free
 * Software Foundation, either version 3 of the License, or (at your option) any
 * later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
 * FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more
 * details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see
 * [https://www.gnu.org/licenses/](https://www.gnu.org/licenses/).
 */

import type { S3Client as AwsS3Client } from '@aws-sdk/client-s3';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { PuterServer } from '../../server.js';

/** `body` is null for a delete marker. */
interface StoredVersion {
    id: string;
    body: Buffer | null;
}

type Input = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const s3Error = (name: string, status: number) =>
    Object.assign(new Error(name), {
        name,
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
    /** Told of each command sent; throwing fails it. */
    onSend?: (name: string, input: Input) => void;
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
        this.#store(key, Buffer.from(body));
        return '"etag"';
    }

    /** Newest first. */
    versionsOf(key: string): StoredVersion[] {
        return [...(this.objects.get(key) ?? [])].reverse();
    }

    #store(key: string, body: Buffer | null): string | undefined {
        const id = this.versioning === 'Enabled' ? randomUUID() : 'null';
        const versions = (this.objects.get(key) ?? []).filter(
            (version) => version.id !== id,
        );
        versions.push({ id, body });
        this.objects.set(key, versions);
        return this.versioning ? id : undefined;
    }

    #delete(key: string, versionId?: string): void {
        if (versionId === undefined && this.versioning) {
            this.#store(key, null);
            return;
        }
        const kept = (this.objects.get(key) ?? []).filter(
            ({ id }) => versionId !== undefined && id !== versionId,
        );
        if (kept.length > 0) this.objects.set(key, kept);
        else this.objects.delete(key);
    }

    #live(key: string, missing = 'NoSuchKey') {
        const live = this.objects.get(key)?.at(-1);
        if (!live?.body) throw s3Error(missing, 404);
        return { id: live.id, body: live.body };
    }

    #putPart(uploadId: string, partNumber: number, body: Buffer): string {
        const parts = this.#parts.get(uploadId);
        if (!parts) throw s3Error('NoSuchUpload', 404);
        parts.set(partNumber, body);
        return `"${createHash('md5').update(body).digest('hex')}"`;
    }

    async #send(name: string, input: Input): Promise<unknown> {
        this.onSend?.(name, input);
        const key = String(input.Key);
        switch (name) {
            case 'PutObjectCommand':
                return {
                    VersionId: this.#store(key, await toBuffer(input.Body)),
                };
            case 'CopyObjectCommand': {
                const [, ...source] = String(input.CopySource).split('/');
                const { body } = this.#live(
                    decodeURIComponent(source.join('/')),
                );
                return { VersionId: this.#store(key, body) };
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
            case 'CompleteMultipartUploadCommand': {
                const parts = this.#parts.get(input.UploadId);
                if (!parts) throw s3Error('NoSuchUpload', 404);
                this.#parts.delete(input.UploadId);
                const body = Buffer.concat(
                    [...parts].sort(([a], [b]) => a - b).map(([, b]) => b),
                );
                return { VersionId: this.#store(key, body) };
            }
            case 'AbortMultipartUploadCommand':
                this.#parts.delete(input.UploadId);
                return {};
            case 'HeadObjectCommand': {
                const { id, body } = this.#live(key, 'NotFound');
                return {
                    ContentLength: body.length,
                    ...(this.versioning ? { VersionId: id } : {}),
                };
            }
            case 'GetObjectCommand': {
                const { body } = this.#live(key);
                return {
                    Body: Readable.from([body]),
                    ContentLength: body.length,
                };
            }
            case 'DeleteObjectCommand':
                this.#delete(key, input.VersionId);
                return {};
            case 'DeleteObjectsCommand':
                for (const { Key } of input.Delete.Objects) this.#delete(Key);
                return {};
            default:
                throw new Error(`VersionedS3 does not answer ${name}`);
        }
    }
}
