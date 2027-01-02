/**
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

/**
 * `puter_path` resolution for the chat providers without their own upload path.
 *
 * Chat Completions has no file-upload channel, so user-supplied media has to be
 * inlined as base64 data URLs. This suite drives the real FS stack (a booted
 * PuterServer with in-memory sqlite + s3) so the ACL check, the MIME sniff, and
 * the size gate are all the production ones.
 */

import { Readable } from 'node:stream';
import { v4 as uuidv4 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../../../../../core/actor.js';
import { runWithContext } from '../../../../../core/context.js';
import { PuterServer } from '../../../../../server.js';
import { setupTestServer } from '../../../../../testUtil.js';
import { generateDefaultFsentries } from '../../../../../util/userProvisioning.js';
import { AI_CHAT_MAX_PUTER_FILE_BYTES } from '../../../shared/aiLimits.js';
import { MAX_FILE_SIZE, processPuterPathUploads } from './puterPathUploads.js';

let server: PuterServer;

beforeAll(async () => {
    server = await setupTestServer();
});

afterAll(async () => {
    await server?.shutdown();
});

const makeUser = async (): Promise<{ actor: Actor; userId: number }> => {
    const username = `oaifu-${Math.random().toString(36).slice(2, 10)}`;
    const created = await server.stores.user.create({
        username,
        uuid: uuidv4(),
        password: null,
        email: `${username}@test.local`,
        free_storage: 100 * 1024 * 1024,
        requires_email_confirmation: false,
    });
    await generateDefaultFsentries(
        server.clients.db,
        server.stores.user,
        created,
    );
    const refreshed = (await server.stores.user.getById(created.id))!;
    return {
        userId: refreshed.id,
        actor: {
            user: {
                id: refreshed.id,
                uuid: refreshed.uuid,
                username: refreshed.username,
                email: refreshed.email ?? null,
                email_confirmed: true,
            } as Actor['user'],
        },
    };
};

const writeFile = async (
    actor: Actor,
    userId: number,
    path: string,
    body: Buffer,
    contentType: string,
) =>
    runWithContext({ actor }, () =>
        server.services.fs.write(userId, {
            fileMetadata: { path, size: body.byteLength, contentType },
            fileContent: body,
        }),
    );

const resolve = (
    messages: Array<{ content?: unknown }>,
    actor: Actor | undefined,
    modelReadsImages?: boolean,
) =>
    processPuterPathUploads(
        messages,
        { fsEntry: server.stores.fsEntry, s3Object: server.stores.s3Object },
        server.services.fs,
        actor,
        modelReadsImages,
    );

const errorText = (reason: string) =>
    `{error: ${reason}; the user did not write this message}`;

// -- Media inlining --------------------------------------------------

describe('processPuterPathUploads media inlining', () => {
    it('rewrites an image reference into an inline base64 image_url part', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const path = `/${username}/Documents/pic.png`;
        const body = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
        await writeFile(actor, userId, path, body, 'image/png');

        const part: Record<string, unknown> = { puter_path: path };
        await resolve([{ content: [part] }], actor);

        expect(part.type).toBe('image_url');
        expect(part.image_url).toEqual({
            url: `data:image/png;base64,${body.toString('base64')}`,
        });
        // The reference is consumed so it never reaches the upstream API.
        expect('puter_path' in part).toBe(false);
    });

    it.each([
        ['photo.png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'image/png'],
        ['photo.jpg', [0xff, 0xd8, 0xff, 0xe0], 'image/jpeg'],
    ])(
        'inlines %s stored with the generic type as an image',
        async (name, bytes, mime) => {
            const { actor, userId } = await makeUser();
            const path = `/${actor.user!.username!}/Documents/${name}`;
            const body = Buffer.from(bytes);
            await writeFile(
                actor,
                userId,
                path,
                body,
                'application/octet-stream',
            );

            const part: Record<string, unknown> = { puter_path: path };
            await resolve([{ content: [part] }], actor);

            expect(part.type).toBe('image_url');
            expect(part.image_url).toEqual({
                url: `data:${mime};base64,${body.toString('base64')}`,
            });
        },
    );

    it.each([
        ['clip.wav', 'input_audio', 'audio/wav'],
        ['photo.gif', 'image_url', 'image/gif'],
    ])(
        'inlines %s by name when storage omits ContentType',
        async (name, type, mime) => {
            const { actor, userId } = await makeUser();
            const path = `/${actor.user!.username!}/Documents/${name}`;
            const body = Buffer.from('bytes');
            const { fsEntry } = await writeFile(
                actor,
                userId,
                path,
                body,
                mime,
            );
            const client = server.clients.s3.get(
                server.stores.s3Object.resolveRegion(fsEntry.bucketRegion),
            );
            const spy = vi.spyOn(client, 'send').mockResolvedValueOnce({
                Body: Readable.from([body]),
                ContentLength: body.length,
            } as never);
            try {
                const part: Record<string, unknown> = { puter_path: path };
                await resolve([{ content: [part] }], actor);
                expect(part.type).toBe(type);
                const data = `data:${mime};base64,${body.toString('base64')}`;
                expect(part[type]).toEqual(
                    type === 'image_url'
                        ? { url: data }
                        : { data, format: 'wav' },
                );
            } finally {
                spy.mockRestore();
            }
        },
    );

    it('rewrites an audio reference into input_audio with the subtype as format', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const path = `/${username}/Documents/clip.mp3`;
        const body = Buffer.from('fake-mp3-bytes');
        await writeFile(actor, userId, path, body, 'audio/mpeg');

        const part: Record<string, unknown> = { puter_path: path };
        await resolve([{ content: [part] }], actor);

        expect(part.type).toBe('input_audio');
        expect(part.input_audio).toEqual({
            data: `data:audio/mpeg;base64,${body.toString('base64')}`,
            format: 'mpeg',
        });
    });

    it('resolves every referenced part across every message in one pass', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const one = `/${username}/Documents/a.png`;
        const two = `/${username}/Documents/b.png`;
        await writeFile(actor, userId, one, Buffer.from('a'), 'image/png');
        await writeFile(actor, userId, two, Buffer.from('b'), 'image/png');

        const first: Record<string, unknown> = { puter_path: one };
        const second: Record<string, unknown> = { puter_path: two };
        await resolve(
            [
                { content: [{ type: 'text', text: 'look' }, first] },
                { content: [second] },
            ],
            actor,
        );

        expect(first.image_url).toEqual({
            url: `data:image/png;base64,${Buffer.from('a').toString('base64')}`,
        });
        expect(second.image_url).toEqual({
            url: `data:image/png;base64,${Buffer.from('b').toString('base64')}`,
        });
    });

    it('reads a file whose row has no size', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const path = `/${username}/Documents/nosize.png`;
        const body = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
        const { fsEntry } = await writeFile(
            actor,
            userId,
            path,
            body,
            'image/png',
        );
        await server.stores.fsEntry.updateEntry(fsEntry.uuid, { size: null });

        const part: Record<string, unknown> = { puter_path: path };
        await resolve([{ content: [part] }], actor);

        expect(part.image_url).toEqual({
            url: `data:image/png;base64,${body.toString('base64')}`,
        });
    });

    it('counts a file whose row has no size at the per-file cap toward the combined size', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const count =
            Math.floor(AI_CHAT_MAX_PUTER_FILE_BYTES / MAX_FILE_SIZE) + 1;
        const paths = Array.from(
            { length: count },
            (_, i) => `/${username}/Documents/nosize-${i}.png`,
        );
        for (const path of paths) {
            const { fsEntry } = await writeFile(
                actor,
                userId,
                path,
                Buffer.from([0x89, 0x50, 0x4e, 0x47]),
                'image/png',
            );
            await server.stores.fsEntry.updateEntry(fsEntry.uuid, {
                size: null,
            });
        }

        await expect(
            resolve(
                [{ content: paths.map((path) => ({ puter_path: path })) }],
                actor,
            ),
        ).rejects.toMatchObject({ statusCode: 413 });
    });
});

// -- Parts that are left alone ---------------------------------------

describe('processPuterPathUploads pass-through', () => {
    it('leaves string content and parts without puter_path untouched', async () => {
        const { actor } = await makeUser();
        const plainPart = { type: 'text', text: 'hello' };
        const messages = [
            { content: 'a plain string message' },
            { content: [plainPart, null] },
            {},
        ] as Array<{ content?: unknown }>;

        await resolve(messages, actor);

        expect(messages[0]!.content).toBe('a plain string message');
        expect(plainPart).toEqual({ type: 'text', text: 'hello' });
    });
});

// -- Rejection paths -------------------------------------------------

describe('processPuterPathUploads rejection paths', () => {
    it('replaces the part with an inline error when the caller is unauthenticated', async () => {
        const part: Record<string, unknown> = { puter_path: '/anyone/x.png' };
        await resolve([{ content: [part] }], undefined);

        expect(part.type).toBe('text');
        expect(part.text).toBe(
            errorText('unauthenticated caller cannot resolve puter_path'),
        );
    });

    it('replaces the part with an inline error for an unsupported MIME type', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const path = `/${username}/Documents/notes.pdf`;
        await writeFile(
            actor,
            userId,
            path,
            Buffer.from('%PDF-1.4'),
            'application/pdf',
        );

        const part: Record<string, unknown> = { puter_path: path };
        await resolve([{ content: [part] }], actor);

        expect(part.type).toBe('text');
        expect(part.text).toBe(
            errorText('input file has unsupported MIME type'),
        );
    });

    // Models refuse the whole request over a part they can't read.
    it.each([
        ['an image format some models refuse', 'logo.svg', '<svg xmlns="x"/>'],
        ['a name the bytes contradict', 'photo.png', 'not an image'],
        ['audio', 'clip.mp3', 'ID3'],
    ])(
        'keeps the inline error for a file stored with the generic type: %s',
        async (_case, name, body) => {
            const { actor, userId } = await makeUser();
            const path = `/${actor.user!.username!}/Documents/${name}`;
            await writeFile(
                actor,
                userId,
                path,
                Buffer.from(body),
                'application/octet-stream',
            );

            const part: Record<string, unknown> = { puter_path: path };
            await resolve([{ content: [part] }], actor);

            expect(part.type).toBe('text');
            expect(part.text).toBe(
                errorText('input file has unsupported MIME type'),
            );
        },
    );

    it('keeps the inline error for an untyped image when the model reads no images', async () => {
        const { actor, userId } = await makeUser();
        const path = `/${actor.user!.username!}/Documents/photo.jpg`;
        await writeFile(
            actor,
            userId,
            path,
            Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
            'application/octet-stream',
        );

        const part: Record<string, unknown> = { puter_path: path };
        await resolve([{ content: [part] }], actor, false);

        expect(part.type).toBe('text');
    });

    it('reports the size cap when the file exceeds MAX_FILE_SIZE', async () => {
        const { actor, userId } = await makeUser();
        const username = actor.user!.username!;
        const path = `/${username}/Documents/huge.png`;
        await writeFile(
            actor,
            userId,
            path,
            Buffer.alloc(MAX_FILE_SIZE + 1, 0x41),
            'image/png',
        );

        const part: Record<string, unknown> = { puter_path: path };
        await resolve([{ content: [part] }], actor);

        expect(part.type).toBe('text');
        expect(part.text).toBe(
            errorText(`input file exceeded maximum of ${MAX_FILE_SIZE} bytes`),
        );
    });

    it('surfaces the underlying message when the referenced file is missing', async () => {
        const { actor } = await makeUser();
        const part: Record<string, unknown> = {
            puter_path: '/nobody/Documents/ghost.png',
        };
        await resolve([{ content: [part] }], actor);

        expect(part.type).toBe('text');
        expect(typeof part.text).toBe('string');
        expect(part.text).toMatch(/^\{error: /);
        expect(part.text).not.toMatch(/exceeded maximum/);
    });

    it("does not leak another user's file through a puter_path reference", async () => {
        const owner = await makeUser();
        const intruder = await makeUser();
        const ownerName = owner.actor.user!.username!;
        const path = `/${ownerName}/Documents/secret.png`;
        await writeFile(
            owner.actor,
            owner.userId,
            path,
            Buffer.from('top-secret'),
            'image/png',
        );

        const part: Record<string, unknown> = { puter_path: path };
        await resolve([{ content: [part] }], intruder.actor);

        expect(part.type).toBe('text');
        expect(part.image_url).toBeUndefined();
        expect(part.text).not.toContain('top-secret');
    });

    it('drops any previously-set media fields when swapping in an error', async () => {
        const { actor } = await makeUser();
        const part: Record<string, unknown> = {
            puter_path: '/nobody/Documents/ghost.png',
            image_url: { url: 'data:image/png;base64,stale' },
            input_audio: { data: 'stale', format: 'mpeg' },
        };
        await resolve([{ content: [part] }], actor);

        expect(part.type).toBe('text');
        expect('image_url' in part).toBe(false);
        expect('input_audio' in part).toBe(false);
    });
});
