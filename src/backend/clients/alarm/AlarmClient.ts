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

import { inspect } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import type { IConfig, PagerSeverity, SeverityRule } from '../../types';
import { PuterClient } from '../types';
import {
    meetsMinSeverity,
    resolveCallGroup,
    resolveSeverityOverride,
} from './severity';
import { createSlackAlertHandler, truncate } from './slack';
import { sourceLocation } from './stack';
import type {
    Alarm,
    AlarmCall,
    AlarmFields,
    AlarmOptions,
    AlertDelivery,
    AlertHandler,
    AlertPayload,
    CallHandler,
} from './types';

export type {
    Alarm,
    AlarmCall,
    AlarmFields,
    AlarmOptions,
    AlertDelivery,
    AlertHandler,
    AlertPayload,
    CallHandler,
} from './types';
export type { PagerSeverity } from '../../types';

// -- Types ------------------------------------------------------------

interface RegisteredHandler {
    name: string;
    /** Lowest severity this transport accepts. */
    minSeverity: PagerSeverity;
    handler: AlertHandler;
}

/** Severity used when neither the call site nor config picks one. */
const FALLBACK_SEVERITY: PagerSeverity = 'critical';
/**
 * An alarm that hasn't recurred for this long is forgotten; its next occurrence
 * is a new alarm with a fresh count. Kept far past the chat transport's repeat
 * throttle so a slowly recurring fault still counts as one alarm.
 */
export const ALARM_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * Most alarms held at once. Ids that embed a user or key can outrun the idle
 * window; past this the least recently raised alarm is dropped.
 */
export const MAX_TRACKED_ALARMS = 1000;

// A fast-recurring fault repeats far faster than it is useful to report, and
// every report allocates a log line and a payload. Report every occurrence up
// to the burst, then one per interval; `count` still tracks all of them.
const REPEAT_REPORT_BURST = 10;
const REPEAT_REPORT_INTERVAL = 500;

const shouldReportRepeat = (count: number): boolean =>
    count <= REPEAT_REPORT_BURST || count % REPEAT_REPORT_INTERVAL === 0;
/** How often an unreported repeat re-sends its alarm's open call. */
const CALL_REFRESH_MS = 60 * 1000;
/** Longest a call waits on transports for links before it goes out without. */
const CALL_LINK_WAIT_MS = 15 * 1000;
/** Longest message or field value written to an event log line. */
const MAX_EVENT_VALUE = 4000;
/** Longer stdout lines can reach the log store split into several entries. */
const MAX_EVENT_LINE = 15_000;
/** Values aren't cut below this to fit the line, however many there are. */
const MIN_EVENT_VALUE = 100;

// -- Helpers ----------------------------------------------------------

/**
 * Deterministic short identifier derived from an alarm ID. Produces a readable
 * 3-word slug like "amber-delta-fox".
 */
const WORD_POOL = [
    'alpha',
    'amber',
    'arc',
    'bolt',
    'cape',
    'cask',
    'core',
    'crow',
    'dawn',
    'delta',
    'dune',
    'echo',
    'edge',
    'elk',
    'fern',
    'flint',
    'fog',
    'fox',
    'gate',
    'glow',
    'haze',
    'helm',
    'hive',
    'jade',
    'keel',
    'knot',
    'lark',
    'lime',
    'lynx',
    'mast',
    'mist',
    'moss',
    'node',
    'nova',
    'opal',
    'orbit',
    'palm',
    'peak',
    'pine',
    'pike',
    'quad',
    'quay',
    'rail',
    'reef',
    'rune',
    'sage',
    'shard',
    'silo',
    'slate',
    'spark',
    'surge',
    'tarn',
    'tide',
    'vale',
    'vane',
    'wren',
    'yard',
    'yew',
    'zeal',
    'zero',
    'zinc',
    'zone',
];

function shortId(id: string): string {
    const hash = createHash('sha256').update(id).digest();
    const words: string[] = [];
    for (let i = 0; i < 3; i++) {
        words.push(WORD_POOL[hash[i] % WORD_POOL.length]);
    }
    return words.join('-');
}

function displayId(alarm: Alarm): string {
    if (alarm.id.length < 20) return alarm.id;
    return `${alarm.shortId} (${alarm.id.slice(0, 20)}...)`;
}

function cleanFields(fields: AlarmFields): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(fields)) {
        out[key] = inspect(value);
    }
    return out;
}

/**
 * The alert's full details on one line, so a search for the event id shown in
 * chat finds all of them. An `error` field's inspected value carries the
 * stack.
 */
function eventLogLine(alert: AlertPayload): string {
    const prefix = `[alarm] EVENT ${alert.eventId} `;
    const entries = Object.entries(alert.fields);
    // Shrink the values rather than cut the JSON, so the line always parses.
    for (let cap = MAX_EVENT_VALUE; ; cap = Math.floor(cap / 2)) {
        const value = (text: string) =>
            truncate(text, Math.max(cap, MIN_EVENT_VALUE));
        const json = JSON.stringify({
            id: value(alert.id),
            severity: alert.severity,
            count: alert.repeatCount,
            message: value(alert.message),
            ...(alert.source ? { source: alert.source } : {}),
            fields: Object.fromEntries(
                entries.map(([key, text]) => [key, value(text)]),
            ),
        });
        const line = prefix + json;
        if (
            Buffer.byteLength(line) <= MAX_EVENT_LINE ||
            cap <= MIN_EVENT_VALUE
        ) {
            return line;
        }
    }
}

// -- AlarmClient ------------------------------------------------------

/**
 * Manages system alarms and posts them to chat, where the alarm's `channel` key
 * picks the channel and its severity how prominent the post is. Config can
 * retier or mute any alarm id after the fact (`pager.severityOverrides` in
 * {@link IConfig}), and can mark ids that phone someone (`pager.calls`).
 */
export class AlarmClient extends PuterClient {
    /** Ordered by last occurrence: a repeat moves its alarm to the back. */
    private alarms = new Map<string, Alarm>();
    private alertHandlers: RegisteredHandler[] = [];
    private callHandlers: CallHandler[] = [];
    private draining = false;
    private drainLogged = false;

    constructor(config: IConfig) {
        super(config);
    }

    // -- Lifecycle ----------------------------------------------------

    override async onServerStart(): Promise<void> {
        this.registerSlack();
    }

    override onServerPrepareShutdown(): void {
        if (this.draining) return;
        this.draining = true;
        console.log('[alarm] entering drain mode — suppressing new alarms');
    }

    private registerSlack(): void {
        const slackConf = this.config.pager?.slack;
        if (!slackConf?.enabled) return;

        if (!slackConf.botToken && !slackConf.webhookUrl) {
            console.warn(
                '[alarm] Slack enabled but no botToken or webhookUrl configured',
            );
            return;
        }
        if (slackConf.botToken && !slackConf.channel) {
            console.warn('[alarm] Slack botToken needs a default channel');
            return;
        }

        const minSeverity = slackConf.minSeverity ?? 'info';
        this.addAlertHandler(
            createSlackAlertHandler(slackConf, {
                serverId: this.config.serverId,
            }),
            { name: 'slack', minSeverity },
        );

        console.log(
            `[alarm] Slack handler registered (min severity: ${minSeverity})`,
        );
    }

    // -- Public API ---------------------------------------------------

    /**
     * Create or update an alarm. If the alarm ID already exists, the occurrence
     * count is incremented and a repeat alert is dispatched. An alarm idle for
     * {@link ALARM_IDLE_TTL_MS} is forgotten, so its next occurrence is new.
     *
     * `severity` is how urgent it is. critical — an unhandled server error.
     * error — the same urgency; prefer `critical` or `warning`. warning — worth
     * a look today. info — a record for the area that owns it. Nothing phones
     * anyone unless `pager.calls` names the alarm id.
     *
     * Omit it to take `pager.defaultSeverity` (itself defaulting to
     * 'critical'). Operators can retier or mute any alarm id from config
     * afterwards, so the value here is the starting point, not the last word.
     *
     * Pass `channel` to post it to the chat channel of the area that owns it —
     * see {@link AlarmOptions}.
     */
    create(
        id: string,
        message: string,
        fields: AlarmFields = {},
        severity?: PagerSeverity,
        opts: AlarmOptions = {},
    ): void {
        if (this.draining) {
            if (!this.drainLogged) {
                this.drainLogged = true;
                console.log('[alarm] suppressing alarm while draining');
            }
            return;
        }

        this.evict();
        const existing = this.alarms.get(id);

        if (existing) {
            this.alarms.delete(id);
            this.alarms.set(id, existing);
            // The latest call decides where a repeat goes, and a new route is
            // reported past the repeat backoff, so an escalation is seen.
            const rerouted =
                existing.severity !== severity ||
                existing.channel !== opts.channel;
            existing.severity = severity;
            existing.channel = opts.channel;
            existing.summary = opts.summary;
            this.recordOccurrence(existing, message, fields);
            this.handleRepeat(existing, rerouted);
            return;
        }

        const alarm: Alarm = {
            id,
            shortId: shortId(id),
            message,
            fields,
            severity,
            channel: opts.channel,
            summary: opts.summary,
            // `recordOccurrence` below stamps the first occurrence; seeding one
            // here too would report every alarm as one occurrence ahead.
            count: 0,
            lastSeen: 0,
        };
        if (fields.error) alarm.error = fields.error;

        this.alarms.set(id, alarm);
        this.recordOccurrence(alarm, message, fields);
        this.evict();
        this.handleNew(alarm);
    }

    /** Clear an active alarm. */
    clear(id: string): void {
        const alarm = this.alarms.get(id);
        if (!alarm) return;

        this.alarms.delete(id);
        console.log(`[alarm] CLEAR ${displayId(alarm)} :: ${alarm.message}`);
    }

    /**
     * Register an additional alert handler. Handlers are called for every alarm
     * that isn't muted by config and is at least as severe as the handler's
     * `minSeverity` (default: everything).
     */
    addAlertHandler(
        handler: AlertHandler,
        opts: { name?: string; minSeverity?: PagerSeverity } = {},
    ): void {
        this.alertHandlers.push({
            name: opts.name ?? `handler-${this.alertHandlers.length}`,
            minSeverity: opts.minSeverity ?? 'info',
            handler,
        });
    }

    /**
     * Register a handler for alarms `pager.calls.rules` says phone someone. It
     * runs once the transports that took the alarm settle, with the links they
     * returned. Call groups aren't resolved until one is registered.
     */
    addCallHandler(handler: CallHandler): void {
        this.callHandlers.push(handler);
    }

    // -- Internals ----------------------------------------------------

    /**
     * Drop idle alarms, then the least recently raised ones past the cap. The
     * map's order puts both at the front, so this stops at the first keeper.
     */
    private evict(): void {
        const now = Date.now();
        for (const alarm of this.alarms.values()) {
            if (
                this.alarms.size <= MAX_TRACKED_ALARMS &&
                now - alarm.lastSeen < ALARM_IDLE_TTL_MS
            ) {
                return;
            }
            this.alarms.delete(alarm.id);
        }
    }

    private recordOccurrence(
        alarm: Alarm,
        message: string,
        fields: AlarmFields,
    ): void {
        alarm.message = message;
        alarm.fields = { ...alarm.fields, ...fields };
        alarm.count++;
        alarm.lastSeen = Date.now();
        if (fields.error) alarm.error = fields.error;
    }

    private handleNew(alarm: Alarm): void {
        console.error(`[alarm] ACTIVE ${displayId(alarm)} :: ${alarm.message}`);

        if (alarm.error) {
            console.error(alarm.error);
        }

        this.dispatchAlert(alarm);
    }

    private handleRepeat(alarm: Alarm, rerouted: boolean): void {
        if (!rerouted && !shouldReportRepeat(alarm.count)) {
            // Too frequent to report, but still firing: keep its call open.
            if (alarm.call) this.refreshCall(alarm);
            return;
        }

        console.warn(
            `[alarm] REPEAT ${displayId(alarm)} :: ${alarm.message} (${alarm.count})`,
        );

        this.dispatchAlert(alarm);
    }

    /**
     * Call-site severity, then the config override, so an operator always has
     * the last word over what the code asked for.
     */
    private resolveSeverity(alarm: Alarm): SeverityRule {
        const base =
            alarm.severity ??
            this.config.pager?.defaultSeverity ??
            FALLBACK_SEVERITY;
        return (
            resolveSeverityOverride(
                alarm.id,
                this.config.pager?.severityOverrides,
            ) ?? base
        );
    }

    private hasHandlerFor(severity: PagerSeverity): boolean {
        return this.alertHandlers.some(({ minSeverity }) =>
            meetsMinSeverity(severity, minSeverity),
        );
    }

    private dispatchAlert(alarm: Alarm): void {
        const resolved = this.resolveSeverity(alarm);
        if (resolved === 'mute') {
            if (!alarm.muteLogged) {
                alarm.muteLogged = true;
                console.log(`[alarm] MUTED by config ${displayId(alarm)}`);
            }
            return;
        }

        const callGroup =
            this.callHandlers.length > 0
                ? resolveCallGroup(alarm.id, this.config.pager?.calls?.rules)
                : undefined;

        // Build nothing for an alarm nothing takes; inspecting the fields is
        // the expensive part.
        if (!callGroup && !this.hasHandlerFor(resolved)) return;

        const repeatCount = alarm.count;
        const trace = alarm.error?.stack;
        const source = sourceLocation(trace);
        const payload: AlertPayload = {
            id: alarm.id || 'something-bad',
            eventId: randomUUID(),
            shortId: alarm.shortId,
            message: alarm.message || alarm.id || 'something bad happened',
            severity: resolved,
            fields: cleanFields(alarm.fields),
            ...(trace ? { trace } : {}),
            ...(source ? { source } : {}),
            repeatCount,
            isRepeat: repeatCount > 1,
            ...(alarm.channel ? { channel: alarm.channel } : {}),
            ...(alarm.summary ? { summary: alarm.summary } : {}),
            ...(callGroup ? { callGroup } : {}),
        };
        console.log(eventLogLine(payload));

        const deliveries: Promise<AlertDelivery | undefined>[] = [];
        for (const registered of this.alertHandlers) {
            if (!meetsMinSeverity(resolved, registered.minSeverity)) continue;
            deliveries.push(deliver(registered, payload));
        }

        if (callGroup)
            void this.raiseCall(alarm, payload, callGroup, deliveries);
    }

    /** A throttled repeat returns no link, so the last call's links carry over. */
    private async raiseCall(
        alarm: Alarm,
        alert: AlertPayload,
        group: string,
        deliveries: Promise<AlertDelivery | undefined>[],
    ): Promise<void> {
        const links: string[] = [];
        const collected = deliveries.map(async (delivery) => {
            const url = (await delivery)?.url;
            if (url) links.push(url);
        });
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
            Promise.all(collected),
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, CALL_LINK_WAIT_MS);
                timer.unref?.();
            }),
        ]);
        clearTimeout(timer);

        const call: AlarmCall = {
            group,
            alert,
            links: links.length > 0 ? [...links] : (alarm.call?.links ?? []),
        };
        alarm.call = call;
        await this.notifyCallHandlers(alarm, call);
    }

    private refreshCall(alarm: Alarm): void {
        const { call, callAt = 0 } = alarm;
        if (!call || Date.now() - callAt < CALL_REFRESH_MS) return;
        void this.notifyCallHandlers(alarm, {
            ...call,
            alert: { ...call.alert, repeatCount: alarm.count, isRepeat: true },
        });
    }

    private async notifyCallHandlers(
        alarm: Alarm,
        call: AlarmCall,
    ): Promise<void> {
        alarm.callAt = Date.now();
        await Promise.all(
            this.callHandlers.map(async (handler) => {
                try {
                    await handler(call);
                } catch (err) {
                    console.error(
                        `[alarm] call handler failed for ${displayId(alarm)}: ${(err as Error)?.message}`,
                    );
                }
            }),
        );
    }
}

/** Run one transport; a failure is logged and never reaches the others. */
async function deliver(
    { name, handler }: RegisteredHandler,
    payload: AlertPayload,
): Promise<AlertDelivery | undefined> {
    try {
        return (await handler(payload)) as AlertDelivery | undefined;
    } catch (err) {
        console.error(
            `[alarm] ${name} alert handler failed for ${payload.eventId}: ${(err as Error)?.message}`,
        );
    }
}
