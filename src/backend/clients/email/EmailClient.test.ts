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

import { createServer, type AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import type { IConfig } from '../../types';
import { digestLines } from '../../services/share/shareNotifyTitle';
import { EmailClient, isPermanentRejection } from './EmailClient';

const FROM = '"Puter" <no-reply@puter.test>';

/**
 * Nodemailer's JSON transport is a real transport that serializes the message
 * instead of talking SMTP — the send path stays genuine while the wire stays
 * local.
 */
const jsonTransportConfig = (overrides: Partial<IConfig> = {}): IConfig =>
    ({
        port: 0,
        extensions: [],
        env: 'prod',
        email: { jsonTransport: true, from: FROM },
        ...overrides,
    }) as unknown as IConfig;

const startClient = (overrides: Partial<IConfig> = {}): EmailClient => {
    const client = new EmailClient(jsonTransportConfig(overrides));
    client.onServerStart();
    return client;
};

/** The JSON transport reports the serialized message on `.message`. */
const sentMessage = (info: unknown) =>
    JSON.parse((info as { message: string }).message) as {
        from: { address: string; name: string };
        to: { address: string }[];
        subject: string;
        html?: string;
        headers?: Record<string, string>;
    };

describe('EmailClient — transport lifecycle', () => {
    it('stops sending once the transport is shut down', async () => {
        const client = startClient();
        expect(
            await client.sendRaw({ to: 'a@b.test', subject: 'up', text: 'x' }),
        ).not.toBeNull();

        client.onServerShutdown();

        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(
            await client.sendRaw({ to: 'a@b.test', subject: 'down', text: 'x' }),
        ).toBeNull();
        warn.mockRestore();
    });

    it('warns at boot when no transport is set', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const client = new EmailClient({
            port: 0,
            extensions: [],
        } as unknown as IConfig);
        client.onServerStart();

        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('no email transport configured'),
        );
        warn.mockRestore();
    });

    it('drops the send and returns null when no transport exists', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const client = new EmailClient({
            port: 0,
            extensions: [],
        } as unknown as IConfig);
        client.onServerStart();

        await expect(
            client.sendRaw({ to: 'a@b.test', subject: 'hi', text: 'hi' }),
        ).resolves.toBeNull();
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('without transport'),
            expect.objectContaining({ to: 'a@b.test' }),
        );
        warn.mockRestore();
    });
});

describe('EmailClient — sending', () => {
    it('sends a rendered template through the transport', async () => {
        const client = startClient();
        const info = await client.sendRaw({
            to: 'user@example.test',
            subject: 'raw subject',
            html: '<p>hello</p>',
            headers: { 'List-Unsubscribe': '<https://puter.test/u>' },
        });

        const message = sentMessage(info);
        expect(message.subject).toBe('raw subject');
        expect(message.to[0].address).toBe('user@example.test');
        expect(message.from.address).toBe('no-reply@puter.test');
        expect(message.headers?.['List-Unsubscribe']).toBe(
            '<https://puter.test/u>',
        );
    });

    it('lets the caller override the from address', async () => {
        const client = startClient();
        const info = await client.sendRaw({
            from: 'ops@puter.test',
            to: 'user@example.test',
            subject: 's',
            text: 't',
        });
        expect(sentMessage(info).from.address).toBe('ops@puter.test');
    });

    it('falls back to the built-in sender when config has none', async () => {
        const client = startClient({
            email: { jsonTransport: true },
        } as unknown as Partial<IConfig>);
        const info = await client.sendRaw({
            to: 'user@example.test',
            subject: 's',
            text: 't',
        });
        expect(sentMessage(info).from.address).toBe('no-reply@puter.com');
    });

    it('refuses an unknown template name', async () => {
        const client = startClient();
        await expect(
            client.send('user@example.test', 'not-a-template' as never),
        ).rejects.toThrow('Unknown email template: not-a-template');
    });

    it('surfaces transport failures to the caller', async () => {
        // Port 1 on loopback is never listening, so the send really fails.
        const client = startClient({
            email: { host: '127.0.0.1', port: 1, from: FROM },
        } as unknown as Partial<IConfig>);

        await expect(
            client.sendRaw({
                to: 'user@example.test',
                subject: 's',
                text: 't',
            }),
        ).rejects.toThrow();
    });
});

describe('isPermanentRejection', () => {
    /** The error of a send to a server giving `replies` instead of accepting. */
    const sendError = async (
        replies: Record<string, string>,
        email: Record<string, unknown> = {},
    ): Promise<unknown> => {
        const smtp = createServer((socket) => {
            socket.on('error', () => {});
            socket.write('220 test\r\n');
            socket.on('data', (chunk) => {
                for (const line of chunk.toString().split('\r\n')) {
                    const verb = line.slice(0, 4).toUpperCase();
                    if (!verb) continue;
                    const accept =
                        verb === 'EHLO'
                            ? '250-test\r\n250 AUTH PLAIN'
                            : '250 OK';
                    socket.write(`${replies[verb] ?? accept}\r\n`);
                }
            });
        });
        await new Promise<void>((resolve) =>
            smtp.listen(0, '127.0.0.1', resolve),
        );
        const client = startClient({
            email: {
                host: '127.0.0.1',
                port: (smtp.address() as AddressInfo).port,
                ignoreTLS: true,
                from: FROM,
                ...email,
            },
        } as unknown as Partial<IConfig>);
        try {
            await client.sendRaw({ to: 'a@puter.test', subject: 's' });
        } catch (err) {
            return err;
        } finally {
            client.onServerShutdown();
            smtp.close();
        }
        throw new Error('the send was accepted');
    };

    it.each([
        ['a refused recipient', { RCPT: '501 Invalid address' }, true],
        ['a refused message', { DATA: '554 Message rejected' }, true],
        ['a deferred recipient', { RCPT: '451 Try again later' }, false],
        ['a bad command sequence', { RCPT: '503 Bad sequence' }, false],
    ])('reads %s', async (_what, replies, permanent) => {
        const err = await sendError(replies);
        expect(err).toMatchObject({ responseCode: expect.any(Number) });
        expect(isPermanentRejection(err)).toBe(permanent);
    });

    it('does not count a failed login or a lost connection', async () => {
        const login = await sendError(
            { AUTH: '535 Authentication failed' },
            { auth: { user: 'test', pass: 'test' } },
        );
        expect(login).toMatchObject({ responseCode: 535 });
        expect(isPermanentRejection(login)).toBe(false);
        expect(isPermanentRejection(new Error('socket hang up'))).toBe(false);
        expect(isPermanentRejection(undefined)).toBe(false);
    });
});

describe('EmailClient — streams', () => {
    const STREAMS = {
        notify: {
            from: '"Notices" <notices@puter.test>',
            headers: { 'X-Example-Stream': 'notify', 'X-Example-Kind': 'n' },
            tagsHeader: 'X-Example-Tags',
        },
        plain: { headers: { 'X-Example-Stream': 'plain' } },
    };
    const streamClient = () =>
        startClient({
            email: { jsonTransport: true, from: FROM, streams: STREAMS },
        } as unknown as Partial<IConfig>);
    const base = { to: 'user@example.test', subject: 's', text: 't' };

    it('adds the stream headers and from address to the message', async () => {
        const info = await streamClient().sendRaw({
            ...base,
            stream: 'notify',
        });

        const message = sentMessage(info);
        expect(message.headers).toMatchObject({
            'X-Example-Stream': 'notify',
            'X-Example-Kind': 'n',
        });
        expect(message.from.address).toBe('notices@puter.test');
    });

    it('lets caller headers and from win over the stream', async () => {
        const info = await streamClient().sendRaw({
            ...base,
            stream: 'notify',
            from: 'ops@puter.test',
            headers: { 'x-example-stream': 'mine' },
        });

        const message = sentMessage(info);
        expect(message.from.address).toBe('ops@puter.test');
        expect(message.headers?.['x-example-stream']).toBe('mine');
        expect(message.headers).not.toHaveProperty('X-Example-Stream');
        expect(message.headers?.['X-Example-Kind']).toBe('n');
    });

    it('keeps the default from address for a stream without one', async () => {
        const info = await streamClient().sendRaw({ ...base, stream: 'plain' });
        expect(sentMessage(info).from.address).toBe('no-reply@puter.test');
    });

    it('leaves the message unchanged for an unknown or missing stream', async () => {
        const client = streamClient();
        for (const stream of ['nope', undefined]) {
            const message = sentMessage(
                await client.sendRaw({ ...base, stream, tags: { a: 'b' } }),
            );
            expect(message.from.address).toBe('no-reply@puter.test');
            expect(message.headers ?? {}).toEqual({});
        }
    });

    it('renders valid tags into the stream tags header and drops the rest', async () => {
        const info = await streamClient().sendRaw({
            ...base,
            stream: 'notify',
            tags: {
                kind: 'share',
                'app.id': 'a-1:x',
                'bad key': 'v',
                ok: 'bad value',
                long: 'x'.repeat(129),
            },
        });
        expect(sentMessage(info).headers?.['X-Example-Tags']).toBe(
            'kind=share, app.id=a-1:x',
        );
    });

    it('keeps a tags header the caller set', async () => {
        const info = await streamClient().sendRaw({
            ...base,
            stream: 'notify',
            headers: { 'X-Example-Tags': 'own=1' },
            tags: { kind: 'share' },
        });
        expect(sentMessage(info).headers?.['X-Example-Tags']).toBe('own=1');
    });

    it('sends no tags header when the stream names none or no tag survives', async () => {
        const client = streamClient();
        const plain = sentMessage(
            await client.sendRaw({
                ...base,
                stream: 'plain',
                tags: { kind: 'share' },
            }),
        );
        expect(plain.headers).toEqual({ 'X-Example-Stream': 'plain' });

        const dropped = sentMessage(
            await client.sendRaw({
                ...base,
                stream: 'notify',
                tags: { 'bad key': 'v' },
            }),
        );
        expect(dropped.headers).not.toHaveProperty('X-Example-Tags');
    });

    it('does not hand stream or tags to the transport', async () => {
        const info = await streamClient().sendRaw({
            ...base,
            stream: 'notify',
            tags: { kind: 'share' },
        });
        const raw = JSON.parse((info as { message: string }).message);
        expect(raw).not.toHaveProperty('stream');
        expect(raw).not.toHaveProperty('tags');
    });

    it('keeps streams out of the transport options', async () => {
        const nodemailer = (await import('nodemailer')).default;
        const create = vi.spyOn(nodemailer, 'createTransport');
        try {
            streamClient();
            expect(create).toHaveBeenCalledTimes(1);
            const [options] = create.mock.calls[0] as [Record<string, unknown>];
            expect(options).not.toHaveProperty('streams');
            expect(options).not.toHaveProperty('from');
            expect(options).toMatchObject({ jsonTransport: true });
        } finally {
            create.mockRestore();
        }
    });

    it('forwards the template send options to sendRaw', async () => {
        const client = streamClient();
        const sendRaw = vi.spyOn(client, 'sendRaw').mockResolvedValue(null);

        await client.send(
            'user@example.test',
            'email_verification_code',
            { code: '1' },
            { stream: 'notify', replyTo: 'r@example.test' },
        );

        expect(sendRaw).toHaveBeenCalledWith(
            expect.objectContaining({
                stream: 'notify',
                replyTo: 'r@example.test',
            }),
        );
    });

    it('applies the stream from address to a template send', async () => {
        const info = await streamClient().send(
            'user@example.test',
            'email_verification_code',
            { code: '1' },
            { stream: 'notify' },
        );
        expect(sentMessage(info).from.address).toBe('notices@puter.test');
    });

    it('reads a stream only from its own config entry', async () => {
        const inherited = Object.create({
            base: { from: 'base@puter.test', headers: { 'X-Example-B': '1' } },
        });
        const client = startClient({
            email: { jsonTransport: true, from: FROM, streams: inherited },
        } as unknown as Partial<IConfig>);
        const message = sentMessage(
            await client.sendRaw({ ...base, stream: 'base' }),
        );
        expect(message.from.address).toBe('no-reply@puter.test');
        expect(message.headers ?? {}).toEqual({});
    });

    it('prints the stream name and no tags when no transport is configured', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const client = new EmailClient({
                port: 0,
                extensions: [],
            } as unknown as IConfig);
            await client.sendRaw({
                ...base,
                stream: 'notify',
                tags: { kind: 'share' },
            });
            const printed = warn.mock.calls[0][1] as Record<string, unknown>;
            expect(printed).not.toHaveProperty('tags');
            expect(printed.stream).toBe('notify');
        } finally {
            warn.mockRestore();
        }
    });
});

describe('EmailClient — template rendering', () => {
    it('renders the code into both subject and body', async () => {
        const client = startClient();
        const captured: { subject?: string; html?: string } = {};
        const original = client.sendRaw.bind(client);
        vi.spyOn(client, 'sendRaw').mockImplementation(async (options) => {
            captured.subject = options.subject;
            captured.html = options.html;
            return original(options);
        });

        await client.send('user@example.test', 'email_verification_code', {
            code: '424242',
        });

        expect(captured.subject).toBe('424242 is your confirmation code');
        expect(captured.html).toContain('<strong>424242</strong>');
    });

    it('does not HTML-escape values in the plain-text subject header', async () => {
        const client = startClient();
        const captured: { subject?: string } = {};
        vi.spyOn(client, 'sendRaw').mockImplementation(async (options) => {
            captured.subject = options.subject;
            return null;
        });

        await client.send('dev@example.test', 'app-user-feedback', {
            owner_username: 'dev',
            sender_username: 'user',
            sender_email: null,
            app_title: "Bob's App & Games",
            app_name: 'bobs-app',
            app_link: 'https://puter.example/app/bobs-app',
            message: 'hi',
        });

        // A subject is not HTML — entities would render literally in the
        // recipient's mail client.
        expect(captured.subject).toBe("New user feedback for Bob's App & Games");
    });

    it('escapes html and converts newlines in nl2br values', async () => {
        const client = startClient();
        let html = '';
        vi.spyOn(client, 'sendRaw').mockImplementation(async (options) => {
            html = options.html ?? '';
            return null;
        });

        await client.send('dev@example.test', 'listing-rejected', {
            app_name: 'demo',
            app_title: 'Demo',
            reason: 'first & "only"\n<b>line</b>',
        });

        expect(html).toContain(
            'first &amp; &quot;only&quot;<br />&lt;b&gt;line&lt;/b&gt;',
        );
    });

    it('renders an empty string for a missing nl2br value', async () => {
        const client = startClient();
        let html = '';
        vi.spyOn(client, 'sendRaw').mockImplementation(async (options) => {
            html = options.html ?? '';
            return null;
        });

        await client.send('dev@example.test', 'listing-rejected', {
            app_name: 'demo',
            app_title: 'Demo',
        });

        expect(html).toContain('<blockquote></blockquote>');
    });
});

describe('EmailClient — share notification templates', () => {
    /** Captures both parts of a send without touching the transport. */
    const renderShare = async (
        template: 'file_shared_with_you' | 'file_shared_invite',
        values: Record<string, unknown>,
    ) => {
        const client = startClient();
        const captured: { html: string; text: string } = { html: '', text: '' };
        vi.spyOn(client, 'sendRaw').mockImplementation(async (options) => {
            captured.html = options.html ?? '';
            captured.text = options.text ?? '';
            return null;
        });
        await client.send('user@example.test', template, values);
        return captured;
    };

    // Built by the producer rather than hand-shaped, so a change to the digest
    // wording can't leave these fixtures describing a shape it no longer emits.
    const HOLDER = {
        recipient: 'alice',
        subject_line: 'bob shared notes.md with you',
        shares: digestLines([
            {
                username: 'bob',
                count: 1,
                items: [{ name: 'notes.md', link: 'https://puter.test/?shared=%2Fbob%2Fu1%2Fnotes.md' }],
            },
            {
                username: 'carol',
                count: 3,
                items: [{ name: 'a.txt' }, { name: 'b.txt' }],
            },
        ]),
        link: 'https://puter.test/?shared=%2Fbob%2Fu1%2Fnotes.md',
        unsubscribe_url: null,
    };

    it('sends a plain-text alternative beside the html', async () => {
        const { html, text } = await renderShare(
            'file_shared_with_you',
            HOLDER,
        );

        expect(html).toContain('<!DOCTYPE html>');
        // Every sender reaches both parts, so a text-only client loses nothing.
        for (const part of [html, text]) {
            expect(part).toContain('bob');
            expect(part).toContain('notes.md');
            expect(part).toContain('carol');
            expect(part).toContain('+1 more');
        }
        expect(text).not.toContain('<');
    });

    it('escapes item names in the html and leaves them raw in the text', async () => {
        const { html, text } = await renderShare('file_shared_with_you', {
            ...HOLDER,
            shares: digestLines([
                {
                    username: 'bob',
                    count: 1,
                    items: [{ name: 'r&d "notes".md' }],
                },
            ]),
        });

        expect(html).toContain('r&amp;d &quot;notes&quot;.md');
        expect(text).toContain('r&d "notes".md');
    });

    // The name links to the item. The URL is ours, built from the origin and one
    // encoded path, so it stays literal — an entity-escaped `=` would still
    // resolve, but the text part has no parser to undo it.
    it('links a named item to itself in both parts', async () => {
        const link = 'https://puter.test/?shared=%2Fbob%2Fu1%2Fnotes.md';
        const { html, text } = await renderShare('file_shared_with_you', HOLDER);

        expect(html).toContain(`<a href="${link}"`);
        expect(html).toContain(`>notes.md</a>`);
        expect(text).toContain(link);
        expect(html).not.toContain('&#x3D;');
    });

    // An item with no link — an invite, with no account to route to yet —
    // renders as the plain name it always did.
    it('leaves an unlinked item as plain text', async () => {
        const { html } = await renderShare('file_shared_with_you', HOLDER);

        expect(html).toContain('a.txt');
        expect(html).not.toContain('>a.txt</a>');
    });

    it('renders as a responsive single column with no remote assets', async () => {
        const { html } = await renderShare('file_shared_with_you', HOLDER);

        expect(html).toContain(
            '<meta name="viewport" content="width=device-width, initial-scale=1" />',
        );
        expect(html).toContain('@media only screen and (max-width: 600px)');
        expect(html).toContain('@media (prefers-color-scheme: dark)');
        expect(html).toContain('max-width: 600px');
        // Images are the one thing a client can refuse to load, so the design
        // does without them — the layout can't depend on a blocked asset.
        expect(html).not.toContain('<img');
        // The colors have to survive a client that drops the stylesheet.
        expect(html).toContain('style="background-color: #ffffff;');
    });

    it('opens with a preview line that is hidden in the body', async () => {
        const { html } = await renderShare('file_shared_with_you', HOLDER);

        const preheader = html.indexOf('Waiting for you under Shared with me.');
        expect(preheader).toBeGreaterThan(-1);
        expect(html.slice(0, preheader)).toContain('mso-hide: all');
        expect(preheader).toBeLessThan(html.indexOf('Hi alice,'));
    });

    // The button carries every item in the mail, so it is a query string with
    // `&` and `=` in it — which must reach the client as written, in both parts.
    it('points the call to action at Shared with every item picked out', async () => {
        const link =
            'https://puter.test/?shared=%2Fbob%2Fu1%2Fa.txt&shared=%2Fbob%2Fu2%2Fb.txt';
        const { html, text } = await renderShare('file_shared_with_you', {
            ...HOLDER,
            link,
        });

        expect(html).toContain(`href="${link}"`);
        expect(html).toContain('>Open Puter</a>');
        expect(text).toContain(`Open Puter: ${link}`);
        expect(html).not.toContain('&#x3D;');
        expect(html).not.toContain('&amp;shared');
    });

    it('separates senders without a rule above the first', async () => {
        const { html } = await renderShare('file_shared_with_you', HOLDER);

        // One rule between two senders, none leading the list.
        expect(html.split('border-top: 1px solid').length - 1).toBe(1);
    });

    it('offers the unsubscribe link only to a recipient who has an account', async () => {
        const unsubscribe =
            'https://puter.test/unsubscribe?user_uuid=a-uuid&token=a-token';
        const withAccount = await renderShare('file_shared_with_you', {
            ...HOLDER,
            unsubscribe_url: unsubscribe,
        });
        expect(withAccount.html).toContain(`href="${unsubscribe}"`);
        expect(withAccount.text).toContain(unsubscribe);

        const anonymous = await renderShare('file_shared_with_you', HOLDER);
        expect(anonymous.html).not.toContain('/unsubscribe');
        expect(anonymous.text).not.toContain('/unsubscribe');
    });

    it('tells an invited address what to do with it', async () => {
        const { html, text } = await renderShare('file_shared_invite', {
            email: 'new@example.test',
            subject_line: 'bob shared notes.md with you on Puter',
            shares: digestLines([
                { username: 'bob', count: 1, items: [{ name: 'notes.md' }] },
            ]),
            link: 'https://puter.test',
        });

        for (const part of [html, text]) {
            expect(part).toContain('new@example.test');
            expect(part).toContain('Create your free account');
            // An invite has no account to unsubscribe from.
            expect(part).not.toContain('/unsubscribe');
        }
        expect(html).toContain('href="https://puter.test"');
    });
});
