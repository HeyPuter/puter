// Shapes shared across the `puter.events` surface. JSDoc-only; no runtime exports.

/**
 * What a subscription is keyed to. For an `fs:` subject naming something that
 * does not exist yet, this is the nearest existing ancestor and the rest of the
 * subject became `match`. For a `kv:` subject there is no node: `uid` is the app
 * whose store is watched and `path` is the key prefix it anchors at; for one made
 * through a share handle, `uid` is the handle and `path` is empty.
 *
 * @typedef {Object} EventAnchor
 * @property {string} uid The anchor node's uid, or the watched app's id.
 * @property {string} path The anchor node's absolute path, or the key prefix.
 */

/**
 * One filesystem change, as the server projects it. Nothing internal is
 * included: a subscriber gets the node, when it happened, and whether it was
 * their own doing.
 *
 * @typedef {Object} PuterEvent
 * @property {string} id Unique id for this event. Stable across the
 *   subscriptions it was delivered to.
 * @property {string} subject The subject the delivery was projected onto,
 *   naming the node it happened to — `fs:<uid>:<op>`. Not the subject string
 *   you subscribed with.
 * @property {'add' | 'write' | 'move' | 'remove' | 'meta'} op What happened.
 *   `move` covers a move and an in-place rename. `meta` is a change to the
 *   node's metadata; read the values with `puter.fs.getMetadata()`.
 * @property {string} uid The uid of the node the event is about.
 * @property {string} path The path of the node the event is about.
 * @property {string} [from] On a `move`, the path the node left — present only
 *   when the subscription was watching that side.
 * @property {boolean} self `true` when the change was made by the account
 *   holding the subscription.
 * @property {boolean} viaWorker `true` when the change came from server-side
 *   code running as an account, such as a worker using `me.puter`, rather than
 *   from the account directly. Skip your own writes with `self && !viaWorker`.
 * @property {number} ts Milliseconds since the epoch.
 * @property {number} seq Position within one dispatch, for events that fan out
 *   to several subscriptions at once.
 */

/**
 * One key-value change. It carries `key` where a filesystem event carries `uid`
 * and `path` — a KV change happens to a key in a store, and there is no node to
 * name — and the new value only where the subscription asked for it.
 *
 * @typedef {Object} PuterKvEvent
 * @property {string} id Unique id for this event.
 * @property {string} subject `kv:<appId>:<key>`, naming the key that changed,
 *   or `kv:<handle>:<key>` with the key relative to the share handle.
 * @property {'set' | 'del' | 'expire'} op `set` for a write, `del` for a
 *   removal, `expire` when only the key's lifetime changed.
 * @property {string} key The key the event is about.
 * @property {unknown} [value] What the key holds after the change — the
 *   written value on a `set`, `null` on a `del`. Present only on a
 *   subscription made with `includeValue`. Left out when the value is over
 *   16 KB serialized, when the change already went out with its value to 128
 *   subscriptions, or through a share handle whose share is at `watch`. Read
 *   the key when it's absent. An `expire` never carries one.
 * @property {boolean} self `true` when the change was made by the account
 *   holding the subscription.
 * @property {boolean} viaWorker As on {@link PuterEvent}.
 * @property {number} ts Milliseconds since the epoch.
 * @property {number} seq Position within one dispatch, for events that fan out
 *   to several subscriptions at once.
 */

/**
 * One notification, as the events layer projects it. The same object whether it
 * arrived live or came back from `fetch()`, and `id` is the notification's own
 * uid on both — which is what lets a client that reconnects mid-catch-up drop
 * the copy it already has.
 *
 * @typedef {Object} PuterNotifEvent
 * @property {string} id The notification's uid, and the dedup key together with
 *   `ts` when `replaced` is set.
 * @property {string} subject `notif:<appId|userId>:<audience>`, naming the
 *   slice of the mailbox it belongs to.
 * @property {'post'} op A posting.
 * @property {string} uid The notification's uid, as the mailbox names it.
 * @property {string} type What kind of notification it is, from the published
 *   catalog — `share.received`, `app.worker.deployed`, and so on.
 * @property {'account' | 'developer' | 'app-user'} audience Who the recipient
 *   is in relation to it: their account, an app they own, or an app they use.
 * @property {string | null} appUid The app it is about, or `null` for one from
 *   the platform itself.
 * @property {Record<string, unknown>} notification The stored payload: always
 *   `type`, a `title` on everything Puter sends, and fields that depend on
 *   `type`.
 * @property {true} [replaced] Present when it replaced an earlier notification
 *   under the same uid.
 * @property {boolean} self Always `true`: a mailbox is your own.
 * @property {number} ts When it was created, in milliseconds since the epoch.
 *   On a replacement, when it was replaced, and the same on its live and
 *   fetched copies.
 * @property {number} seq Position within one dispatch.
 */

/**
 * A live dismissal, carrying metadata and no notification content.
 * @typedef {Omit<PuterNotifEvent, 'op' | 'notification' | 'replaced'> & { op: 'dismiss' }} PuterNotifDismissEvent
 */

/**
 * Options for {@link import('./fetch.js').fetch}.
 *
 * @typedef {Object} EventFetchOptions
 * @property {string} subject What to read. Only `notif:` subjects have a store
 *   behind them — `notif:account` for your account's notifications (never
 *   visible to an app), `notif:app-user` for an app's own, or
 *   `notif:<appId>:<audience>` in full.
 * @property {string} [cursor] The `cursor` from the previous page. Absent
 *   starts from the oldest notification still kept. A read from a cursor also
 *   returns notifications replaced since, even ones from earlier pages.
 * @property {string} [after] The older name for `cursor`, still accepted.
 *   `cursor` wins when both are given.
 * @property {'start' | 'end'} [from] Where a read with no cursor starts:
 *   `'start'` (the default) at the oldest notification still kept, `'end'` past
 *   the newest, answering an empty page whose `cursor` returns only what comes
 *   after it. Ignored when a cursor is given.
 * @property {number} [limit] Events per page. Capped at 200; defaults to 50.
 */

/**
 * One page of missed events.
 *
 * @typedef {Object} EventFetchPage
 * @property {PuterNotifEvent[]} items The events, oldest first.
 * @property {string} [cursor] Pass back as `cursor` to read the next page.
 *   Absent means there is nothing after this page — for now.
 */

/**
 * Stands in for events that happened and were not delivered — a per-event
 * ceiling was hit, deliveries were coming faster than the subscription's
 * allowance, or the connection was down. It carries no `uid` or `path`,
 * because what was dropped is exactly what it cannot name: treat it as
 * "re-read the anchor", never as "nothing changed".
 *
 * @typedef {Object} EventGapMarker
 * @property {string} id Unique id for the dispatch the gap happened in, or a
 *   fresh one for a `reconnect` gap.
 * @property {string} subject The subject that was being delivered; for
 *   `reconnect`, the subject the subscription was made with.
 * @property {'gap'} op Always `'gap'`.
 * @property {string} reason Why the delivery was dropped —
 *   `matched_subscription_limit`, `filter_evaluation_limit`,
 *   `delivery_rate_limit`, `backlog_overflow` when undelivered events were
 *   shed to stay inside a backlog cap, `suspended_backlog_expired` when a
 *   suspended subscription held them past its deadline, `handler_rejected`
 *   when the subscription's handler refused the delivery outright, or
 *   `reconnect` once a session subscription is back after its connection
 *   dropped, in place of whatever changed while it was down.
 * @property {number} ts Milliseconds since the epoch.
 */

/**
 * What a handler is called with. An object rather than the event itself, so
 * more can be added to the call without breaking existing handlers.
 *
 * The last three arrive only on a persistent subscription, and are what let one
 * handler body run unchanged here and in the app's events worker.
 *
 * @typedef {Object} EventDelivery
 * @property {PuterEvent | PuterKvEvent | PuterNotifEvent | PuterNotifDismissEvent | EventGapMarker} event The delivered
 *   event, or a gap marker in place of events that were dropped.
 * @property {Readonly<Record<string, unknown>>} [ctx] The `context` the
 *   subscription was created with, frozen. Present only for a persistent
 *   subscription; a session subscription carries none.
 * @property {unknown} [user] A `puter` bound to the account holding the
 *   subscription — the ambient one when the handler runs in a client.
 * @property {(input: unknown, init?: unknown) => Promise<unknown>} [fetch]
 *   `puter.net.fetch` where it exists, the environment's `fetch` otherwise.
 * @property {() => Promise<void>} [ack] Optional. Marks a `queue` delivery done
 *   before the handler finishes, so a later throw does not undo it. Resolving
 *   marks it done anyway; a throw drops it unless it is retryable (a network,
 *   timeout, rate-limit or 5xx error, or one thrown with `retry: true`).
 */

/**
 * A subscription handler. Its return value is ignored; a rejected promise is
 * reported and does not affect the subscription.
 *
 * @typedef {(delivery: EventDelivery) => unknown} EventHandler
 */

/**
 * Options for {@link import('./onLocal.js').onLocal}.
 *
 * @typedef {Object} OnLocalOptions
 * @property {(error: Error & { code?: string, reason?: string }) => void} [onError] Called if
 *   the subscription lapses — the connection could not be restored:
 *   re-subscribing failed, the reconnect was refused, or the server kept
 *   closing it. The subscription is gone by then and the handler will not be
 *   called again; subscribe again to resume. Without this, a lapse is reported
 *   on the console. Also called with `code: 'subscription_ended'` and a
 *   `reason` when the server ends the subscription itself — `reason:
 *   'anchor_deleted'` when the node it was attached to was deleted and it
 *   couldn't move up to a parent.
 * @property {number} [timeout] How long to wait for the server to answer
 *   `subscribe`, in milliseconds. Default `30000`.
 * @property {boolean} [includeValue] `kv:` subjects only: deliver the key's new
 *   value on each event as `event.value`, when it can be inlined (see
 *   `PuterKvEvent.value`).
 */

/**
 * Options for {@link import('./onPersistent.js').onPersistent}.
 *
 * @typedef {Object} OnPersistentOptions
 * @property {string} subject What to watch — the same grammar `onLocal()`
 *   takes, e.g. `fs:~/Documents` or `fs:~/inbox/*.json:add`.
 * @property {boolean} [queue] Work-queue delivery: each event goes to one
 *   consumer at a time and is offered again until acknowledged. Requires a
 *   `handlerName` or an inline `handler`. Without it, every event runs the app's published handler
 *   in its events worker and also reaches every connected client, once each.
 * @property {'broadcast' | 'single'} [delivery] Deprecated: use `queue`.
 *   `'single'` is the same as `queue: true`.
 * @property {unknown[]} [targets] Deprecated and ignored.
 * @property {string} [handlerName] The published handler this subscription
 *   binds to.
 * @property {'app' | 'user'} [handlerScope] Where `handlerName` is looked up.
 *   `'user'` binds to a handler in the signed-in user's own scope.
 * @property {Function | string | { file: string }} [handler] The handler
 *   source. With a `handlerName`, it is sent as a hash, not as source: the
 *   subscription binds only if it matches what is published under that name.
 *   Without one, the source is sent and stored in the signed-in user's own
 *   scope, and runs for this user's events only. A function also runs in this
 *   client for each delivery it receives.
 * @property {Record<string, unknown>} [context] Values the handler needs,
 *   evaluated **now** and delivered as a frozen `ctx` on every invocation.
 *   Capped at 4 KB serialized.
 * @property {number | string} [expiresAt] When the subscription ends by
 *   itself — unix seconds or an ISO-8601 string, and it has to be in the
 *   future.
 * @property {boolean} [includeValue] `kv:` subjects only: deliver the key's new
 *   value on each event as `event.value`, when it can be inlined (see
 *   `PuterKvEvent.value`).
 * @property {(error: Error & { code?: string }) => void} [onError] Called if
 *   this client stops running `handler` because its events connection could
 *   not be restored (`reauth_required` when this session was signed out). The
 *   subscription itself is not ended, and this client takes its deliveries
 *   again once the connection is back — signing in again, or a new
 *   subscription. Only used with a function `handler`; without it, the stop is
 *   reported on the console.
 */

/**
 * What `update()` changes on a persistent subscription.
 *
 * @typedef {Object} UpdatePersistentOptions
 * @property {Record<string, unknown> | null} context Replaces the stored
 *   `context`, evaluated **now** like the one `onPersistent()` takes. `null`
 *   clears it. Capped at 4 KB serialized.
 */

/**
 * A subscription that outlives the connection that made it.
 *
 * `context` values are deliberately absent: the column holds whatever secret
 * the handler needs, and a listing is the one surface an app can call
 * repeatedly. What comes back is its shape — which keys are set, and a hash
 * that changes when any value does.
 *
 * @typedef {Object} PersistentSubscription
 * @property {string} subId The subscription's id, and what `update()` and
 *   `unsubscribe()` name. Stable for the life of the subscription.
 * @property {string} subject For `kv:` and `notif:`, the subject in full form,
 *   e.g. `kv:cart` as `kv:<appId>:cart`. For `fs:`, as passed.
 * @property {EventAnchor} anchor The node it is keyed to.
 * @property {string | null} match The pattern events under the anchor are
 *   matched against, or `null` when the subject named the anchor itself. A
 *   pattern with no wildcard is a path that did not exist yet, and also
 *   covers everything under it.
 * @property {string | null} op The single operation it is limited to, or
 *   `null` for all of them.
 * @property {boolean} queue Whether each event goes to one consumer at a
 *   time and is offered again until acknowledged.
 * @property {boolean} includeValue Whether its `kv:` deliveries carry the
 *   key's new value.
 * @property {string | null} handlerName The handler it is bound to.
 * @property {'user'} [handlerScope] Present when it is bound to a handler in
 *   the user's own scope.
 * @property {string | null} appUid The app that created it, or `null` for one
 *   an account session made.
 * @property {string[] | null} contextKeys Key names of its stored context,
 *   never the values, or `null` when it carries none.
 * @property {string | null} contextHash Hash of its stored context, so a
 *   change is visible without the values.
 * @property {number} createdAt Unix seconds.
 * @property {number | null} expiresAt Unix seconds, or `null` for one with no
 *   end.
 * @property {number | null} suspendedAt When it stopped delivering without
 *   being removed, or `null` while it is live.
 * @property {string | null} suspendedReason Why it stopped —
 *   `handler_not_found`, `failures`, `no_credit`, or `permission_revoked`.
 * @property {() => Promise<void>} [off] Ends the subscription: stops running
 *   its handler here and unsubscribes it. Present on the subscription
 *   `onPersistent()` returns, not on one a listing reports.
 */

/**
 * What a handler a schedule runs gets as `event`. Runs are at least once: a
 * retry, or a run that outlives its timeout, can run one slot twice, with the
 * same `id`. Skip work already done for an `id`.
 *
 * @typedef {Object} PuterScheduleEvent
 * @property {string} subject `schedule:<scheduleId>`.
 * @property {'tick'} op Always `'tick'`.
 * @property {string} id `<scheduleId>:<scheduledFor>`, the same on every
 *   attempt at one run.
 * @property {string} scheduleId The schedule this run belongs to.
 * @property {number} scheduledFor When this run was due, in milliseconds since
 *   the epoch.
 * @property {number} firedAt When this attempt was sent to the handler, in
 *   milliseconds since the epoch.
 * @property {number} missed Runs skipped since the last one that ran, such as
 *   while the schedule was suspended. Only this run happens for them.
 * @property {true} [missedCapped] Present when `missed` stopped counting at
 *   its cap of 1,000.
 * @property {number} attempt Attempts at this run, this one included.
 */

/**
 * What a handler a schedule runs is called with, in the app's events worker.
 *
 * @typedef {Object} ScheduleDelivery
 * @property {PuterScheduleEvent} event The run.
 * @property {Readonly<Record<string, unknown>>} [ctx] The `context` the
 *   schedule was created with, frozen.
 * @property {unknown} [user] A `puter` bound to the account holding the
 *   schedule.
 * @property {(input: unknown, init?: unknown) => Promise<unknown>} [fetch]
 *   `puter.net.fetch` where it exists, the environment's `fetch` otherwise.
 */

/**
 * A handler a schedule runs. Its return value is ignored.
 *
 * @typedef {(delivery: ScheduleDelivery) => unknown} ScheduleHandler
 */

/**
 * Options for {@link import('./schedules.js').onSchedule}. Give exactly one
 * of `every`, `cron` or `at`. Times are an ISO-8601 string with a zone (or a
 * plain date, read as UTC midnight), a `Date`, or milliseconds since the
 * epoch, and are rounded up to the next whole second.
 *
 * @typedef {Object} OnScheduleOptions
 * @property {number | string} [every] Run at this interval: milliseconds, or
 *   a duration like `'30m'`, `'6h'` or `'1d'` (`s`, `m`, `h`, `d`, `w`). A
 *   whole number of seconds, at least the plan's minimum, at most 366 days.
 * @property {string} [cron] Run on a 5-field cron expression, or a nickname
 *   such as `'@daily'`. Standard fields only.
 * @property {string} [tz] The IANA time zone `cron` runs in. Defaults to
 *   `'UTC'`. Only with `cron`.
 * @property {number | string | Date} [at] Run once, at this time. At least 1
 *   second and at most 366 days ahead.
 * @property {number | string | Date} [startAt] For `every`, the first run;
 *   without it, the first run is one interval after create. A past `startAt`
 *   aligns the runs to it, starting at the next one. For `cron`, the earliest
 *   run.
 * @property {number | string | Date} [expiresAt] The last time the schedule may
 *   run, inclusive.
 * @property {number} [maxRuns] Stop after this many runs (1 to 100,000). With
 *   `expiresAt` too, the earlier end wins.
 * @property {string} [handlerName] The published handler each run calls.
 *   Required unless `handler` is given.
 * @property {'app' | 'user'} [handlerScope] Where `handlerName` is looked up.
 *   `'user'` binds to a handler in the signed-in user's own scope.
 * @property {ScheduleHandler | string | { file: string }} [handler] The handler
 *   source. With a `handlerName`, it is sent as a hash: the schedule is refused
 *   unless it matches what is published under that name. Without one, the
 *   source is sent and stored in the signed-in user's own scope. It never runs
 *   in this client.
 * @property {string} [handlerHash] The SHA-256 hex digest of that source, in
 *   place of `handler`.
 * @property {Record<string, unknown>} [context] Values the handler needs,
 *   evaluated **now** and delivered as a frozen `ctx` on every run. Capped at
 *   4 KB serialized. Replace it with `updateSchedule()`.
 */

/**
 * Replacement timing and context for a handler schedule. Any timing key
 * replaces the whole timing definition using the rules of `onSchedule()`.
 *
 * @typedef {Pick<OnScheduleOptions,
 *   'every' | 'cron' | 'tz' | 'at' | 'startAt' | 'expiresAt' | 'maxRuns'> & {
 *     context?: Record<string, unknown> | null;
 * }} HandlerScheduleChanges
 */

/**
 * Changes to a stored notification. Content merges over the stored fields.
 * `null` clears an optional field, restoring its default where applicable.
 *
 * @typedef {Object} DeferredScheduleChanges
 * @property {number | string | Date} [sendAt] Replacement send time.
 * @property {string} [title] Replacement title.
 * @property {string | null} [text] Replacement text.
 * @property {string | null} [icon] Replacement icon URL.
 * @property {string | null} [target] Replacement app path.
 * @property {unknown} [data] Replacement JSON data. `null` clears it.
 * @property {string | null} [group] Replacement group.
 * @property {string | null} [channel] Replacement channel.
 * @property {boolean | null} [sensitive] Replacement privacy setting.
 * @property {'normal' | 'high' | null} [priority] Replacement priority.
 * @property {number | null} [ttl] Replacement push lifetime in seconds.
 */

/** @typedef {HandlerScheduleChanges | DeferredScheduleChanges} ScheduleChanges */

/**
 * A schedule, as its holder sees it. Times are milliseconds since the epoch.
 * `context` values are never returned, only which keys it sets and a hash.
 *
 * @typedef {Object} Schedule
 * @property {string} scheduleId The schedule's id, and what
 *   `removeSchedule()` and `getSchedule()` name.
 * @property {'recurring' | 'once' | 'deferred'} kind `recurring` for `every`
 *   and `cron`, `once` for `at`, `deferred` for a delayed notification.
 * @property {string} appUid The app that created it.
 * @property {string | null} handlerName The handler each run calls, or `null`
 *   once the schedule has ended. For an inline handler, the name the server
 *   gave it, which starts with `@`.
 * @property {'user'} [handlerScope] Present when the handler is in the user's
 *   own scope.
 * @property {string[] | null} contextKeys Key names of its context, or `null`
 *   when it has none or has ended.
 * @property {string | null} contextHash Hash of its context.
 * @property {number | null} every The interval of an `every` schedule, in
 *   milliseconds.
 * @property {string | null} cron The cron expression of a `cron` schedule.
 * @property {string} tz The time zone `cron` runs in; `'UTC'` otherwise.
 * @property {number} startAt The first allowed run. For `once`, its only run.
 * @property {number | null} endsAt The last allowed run, inclusive, from
 *   `expiresAt` or `maxRuns`. For `once`, its only run.
 * @property {'active' | 'suspended' | 'sending' | 'ended'} state `suspended`
 *   while it doesn't run but can resume, `sending` once a delayed
 *   notification has started to go (it can't be cancelled then), `ended` once
 *   it never runs again.
 * @property {string | null} suspendedReason Why it is suspended:
 *   `handler_not_found`, `failures` or `no_credit`.
 * @property {string | null} endReason Why it ended: `removed`, `ended` (its
 *   last run is done), `app_deleted`, `uninstalled`, `permission_revoked`,
 *   `holder_gone`, `app_gone`, `orphaned`, `delivered` or `dropped`.
 * @property {number | null} endedAt When it ended.
 * @property {number | null} nextRunAt The next slot of its definition, or
 *   `null` while suspended or sending, and once ended. A run starts within about a minute
 *   of it; a late or retried run for an earlier slot may fire first.
 * @property {number} createdAt When it was created.
 * @property {() => Promise<void>} [off] Removes the schedule. Present on the
 *   schedule `onSchedule()` returns, not on one a listing reports.
 */

/**
 * Options for {@link import('./schedules.js').listSchedules}.
 *
 * @typedef {Object} ScheduleListOptions
 * @property {number} [limit] Schedules per page. Defaults to 50, capped at 200.
 * @property {string | null} [cursor] The `cursor` from the previous page.
 *   Absent or `null` starts from the first page.
 * @property {boolean} [includeTotal] Adds `total`, the count across every page.
 */

/**
 * Error codes the schedule methods reject with, besides the shared events
 * codes such as `events_disabled` and `too_many_requests`.
 *
 * @typedef {'bad_request'
 *   | 'invalid_request'
 *   | 'events_schedule_invalid'
 *   | 'events_schedule_never_fires'
 *   | 'events_schedule_too_frequent'
 *   | 'events_schedule_app_required'
 *   | 'events_schedule_limit'
 *   | 'events_schedule_budget'
 *   | 'events_schedule_not_found'
 *   | 'events_schedule_sending'
 *   | 'events_schedule_busy'
 *   | 'events_handler_required'
 *   | 'events_handler_forbidden'
 *   | 'events_handler_limit'
 *   | 'events_handler_name_invalid'
 *   | 'events_worker_too_large'
 *   | 'events_user_handlers_disabled'
 *   | 'insufficient_funds'
 *   | 'events_handler_name_required'
 *   | 'events_handler_invalid'
 *   | 'events_handler_hash_unavailable'
 *   | 'events_handler_not_found'
 *   | 'events_handler_hash_mismatch'
 *   | 'events_context_invalid'
 *   | 'events_context_too_large'
 *   | 'events_durable_requires_account'
 *   | 'events_background_consent_required'} ScheduleErrorCode
 */

/**
 * Where a handler operation applies. An app token publishes into its own app
 * and needs neither field; an account session has to name an app it owns.
 *
 * @typedef {Object} HandlerOptions
 * @property {boolean} [replace] Take the name whatever is published under it.
 *   Without this, a publish whose base has moved is refused with
 *   `events_handler_conflict`.
 * @property {string} [appUid] The app to publish into. Required when the
 *   caller is an account session rather than an app.
 * @property {'app' | 'user'} [scope] `'user'` works on the signed-in user's own
 *   handlers for the app instead of the app's. Default `'app'`.
 */

/**
 * One item of a `publishAll()` set.
 *
 * @typedef {Object} HandlerPublication
 * @property {string} name The name subscriptions bind to.
 * @property {Function | string | { file: string }} handler The handler: a
 *   function, its source, or a path to read it from.
 * @property {boolean} [replace] Take the name whatever is published under it.
 */

/**
 * What a publish reports back. Never the source.
 *
 * @typedef {Object} PublishedHandler
 * @property {string} name
 * @property {string} hash SHA-256 of the published source.
 * @property {number} updatedAt Unix seconds.
 * @property {'created' | 'updated' | 'unchanged'} outcome What the publish
 *   did. `unchanged` means the same source was already published.
 * @property {number} resumed Suspended subscriptions this publish brought
 *   back into service.
 */

/**
 * One handler as `puter.events.handlers.list()` reports it.
 *
 * @typedef {Object} HandlerSummary
 * @property {string} name
 * @property {string} hash SHA-256 of the published source.
 * @property {number} updatedAt Unix seconds.
 * @property {number} subscriptions How many subscriptions are bound to this
 *   name, suspended ones included.
 */

/**
 * Options for `puter.events.workers.list()`.
 *
 * @typedef {Object} EventsWorkersListOptions
 * @property {number} [limit] Apps per page.
 * @property {string} [cursor] The `cursor` from a previous page. Absent starts
 *   from the first page.
 */

/**
 * One app of the caller's with published handlers — and so with an events
 * worker standing behind them.
 *
 * @typedef {Object} EventsWorkerSummary
 * @property {'app' | 'user'} scope Whose handlers it runs: the app's, or the
 *   caller's own inside the app.
 * @property {string} appUid
 * @property {string} appName
 * @property {string} appTitle
 * @property {number} handlerCount How many handlers this app has published.
 * @property {number} createdAt When this app's events worker first came into
 *   being — its earliest published handler. Unix seconds.
 * @property {number} updatedAt Its most recently published or updated handler.
 *   Unix seconds.
 * @property {string} [script] The deployed script name, for support/diagnosis.
 *   Only on `scope: 'app'` items.
 */

/**
 * One page of `puter.events.workers.list()`.
 *
 * @typedef {Object} EventsWorkerPage
 * @property {EventsWorkerSummary[]} items
 * @property {string} [cursor] Pass to read the next page. Absent means there
 *   is no next page.
 * @property {boolean} deployable Whether this server actually deploys events
 *   workers. `false` on a self-hosted install without the runtime turned on —
 *   apps can still publish handlers, but nothing runs a background delivery.
 */

/**
 * What `puter.events.workers.destroy()` reports back.
 *
 * @typedef {Object} DestroyedEventsWorker
 * @property {string} appUid
 * @property {'user'} [scope] Present when a user scope was destroyed.
 * @property {number} removed How many handlers were deleted.
 * @property {number} suspended How many subscriptions were suspended as a
 *   result, across all of them.
 */
