---
title: Rate Limits and Quotas
description: The rate limits, usage credits, and storage quotas that apply to Puter.js apps, and how to handle hitting them.
---

<div class="info">This is an advanced reference. Puter.js already handles the common cases: a call that runs out of credit or storage shows the user an upgrade prompt automatically. Read on if you expect high request volumes or want to handle limit errors yourself.</div>

Three independent checks can stop a request:

| Check             | What it limits                                                   | Resets                                  | Error                         |
| ----------------- | ---------------------------------------------------------------- | --------------------------------------- | ----------------------------- |
| **Usage credit**  | What usage costs (AI, requests, egress, KV, storage, workers)    | Monthly, per plan                       | `402` `insufficient_funds`    |
| **Rate limit**    | How many requests are made in a window                           | Rolling window (10 s, 1 min or 1 h)     | `429` `too_many_requests`     |
| **Storage quota** | How many bytes are stored, [earlier versions](/FS/listVersions/) included | When the user deletes files or upgrades | `413` `storage_limit_reached` |

Credit doesn't buy rate-limit headroom, and an empty balance doesn't block reads that cost nothing.

## How limits are counted

Under the [User-Pays Model](/user-pays-model), limits are counted against each user's own account, so one heavy user can't use up your app for everyone else. Every limit on this page is counted in one of these scopes:

| Scope                  | What shares one budget |
| ---------------------- | ---------------------- |
| **Per user, per app**  | One user in one app. **This is the default**: a limit that names no scope uses it. The same user in another app has a separate budget. The Puter desktop and API tokens count as one more app, and each [worker](/Workers/) gets its own budget too. |
| **Per user, all apps** | One user, summed across every app they use. Used for quotas on things an account keeps (subscriptions, share handles, shares per day, uploads in progress) and a few call budgets. |
| **Per app, all users** | One app, summed across all of its users. Used for things a developer publishes, such as event handlers. A user's own handlers in an app are counted separately, per user and per app. |
| **Per network**        | One IP address or device. Used by routes with no signed-in user, such as signed URLs and WebDAV. |

When a quota has both a per-app and an all-apps number, both apply: one app can use up to its per-app share, and all apps together can use up to the all-apps total.

Where a table shows three numbers, they are **paid / free / anonymous**. Paid is any subscription tier. Anonymous is a temporary (guest) account.

### Workers

A [worker](/Workers/) makes its own calls (`me.puter`) from budgets that belong to the worker. They're separate from the budget of the app the worker runs as and from the budgets of the account's other workers. The numbers come from the plan of the account that deployed the worker.

For the limits in the list below, a worker's own calls are counted per visitor:

| Calls                                        | Budget                                                |
| -------------------------------------------- | ----------------------------------------------------- |
| Made while handling a visitor's request      | The listed number for each visitor                    |
| Signed-in visitors at one address, together  | 8 times the listed number                             |
| All visitors together                        | 20 times the listed number                            |
| Made outside a visitor's request             | Twice the listed number, shared by all of those calls |

A visitor is a signed-in Puter user, or else the network address a request to the worker comes from.

- **Signed-in user.** A request that carries the user's Puter token in the `puter-auth` header, as [`user.puter`](/Workers/router/) needs, counts as that user once Puter has checked the token. Puter reuses that check for up to a minute. It ends sooner when the token is revoked, when the user's account is suspended, or at the token's expiry time if it has one. Each user has one budget with the worker, whatever their address, device or number of sessions, so people who share an office or campus address don't share a budget. The signed-in users at one address can together use 8 times the listed number.
- **Address.** Every other request counts by address, so signed-out people behind one address count as one visitor. For IPv6, a visitor is the address's /64 network. This includes requests whose token is invalid, expired or revoked, and requests from temporary accounts and accounts without a confirmed email.

A visitor over their budget gets `429` without using up the budget of the worker's other visitors.

A request that another worker or a Cloudflare Worker makes to the worker has no visitor. The calls it causes count as made outside a visitor's request, and so do calls made more than 15 minutes after a visitor's request arrived.

- [AI](#ai) requests per 10 s and concurrent requests.
- [Key-value store](#key-value-store) calls, `list` calls, and both concurrency limits.
- [Filesystem](#filesystem) `stat`, `readdir`, `readdir` burst, `read`, `write` and multipart upload calls, and `read` and `write` concurrency.
- [All driver calls](#all-driver-calls).

Every other limit stays as listed, with one budget for the worker. A free account's worker can make 30 AI requests per 10 seconds for each visitor and 600 for all of its visitors together, for example.

The OpenAI- and Anthropic-compatible endpoints are the exception. A worker's requests to them count against the account's budget, at the listed limits.

Calls a worker makes for a visitor through `user.puter` count against that visitor's own budget in the app, at the listed limits. Calls an [events worker](/Events/workers/) handler makes through `user` use the listed limits too.

## Usage credit

Usage is charged against the account's monthly allowance at real cost.

- Every account gets a free monthly allowance ([shown in the dashboard](https://puter.com/dashboard#usage)). Paid plans get more; see the [plans page](https://puter.com/dashboard#billing).
- The allowance resets monthly and doesn't roll over. Purchased credits never expire and are spent after the allowance runs out.

When the allowance and purchased credits are both spent, calls that cost credit fail with `402 insufficient_funds`. Key-value and filesystem calls keep working on a reserve of one tenth of the free plan's monthly allowance, so an app can still load and save the user's data. The reserve resets with the allowance, and it isn't shown in the dashboard or in [`puter.auth.getMonthlyUsage()`](/Auth/getMonthlyUsage/). Once the reserve is spent too, these calls fail with `402 insufficient_funds` as well.

The reserve covers these calls:

- The key-value methods [`get()`](/KV/get/), [`set()`](/KV/set/), [`update()`](/KV/update/), [`add()`](/KV/add/), [`incr()`](/KV/incr/), [`decr()`](/KV/decr/), [`expire()`](/KV/expire/) and [`expireAt()`](/KV/expireAt/), and [`list()`](/KV/list/) when it returns values or a total. While the reserve lasts, [`remove()`](/KV/remove/) resolves to the updated value. The methods [`del()`](/KV/del/), [`remove()`](/KV/remove/), [`flush()`](/KV/flush/) and a keys-only [`list()`](/KV/list/) need no credit at all.
- [`puter.teams.getAppConfig()`](/Teams/getAppConfig/) and [`puter.teams.setAppConfig()`](/Teams/setAppConfig/). [`puter.teams.deleteAppConfig()`](/Teams/deleteAppConfig/) needs no credit at all.
- Reading, writing and copying files with [`puter.fs.read()`](/FS/read/), [`puter.fs.write()`](/FS/write/), [`puter.fs.upload()`](/FS/upload/) and [`puter.fs.copy()`](/FS/copy/), signing file URLs, and reading a file through a URL from [`puter.fs.getReadURL()`](/FS/getReadURL/).
- File metadata and search with [`puter.fs.setMetadata()`](/FS/setMetadata/), [`puter.fs.scanMetadata()`](/FS/scanMetadata/), [`puter.fs.search()`](/FS/search/) and [`puter.fs.searchCounts()`](/FS/searchCounts/). A name search and [`puter.fs.getMetadata()`](/FS/getMetadata/) need no credit at all.

Only these calls spend the reserve. Other usage, such as a hosted site's traffic or AI calls, never draws on it.

The main costs:

- **Egress**: every byte sent to a client, on all responses, not just file downloads. This is the one developers underestimate.
- **Requests**: a small flat cost per request, whatever its size.
- **AI**: priced per model. `puter.ai.listModels()` lists the models, and `GET /metering/allCosts` returns the per-model rates.
- **KV and storage operations**: small per-operation costs. Reads served from cache cost a fraction of uncached reads.
- **File metadata**: $0.015 per 1,000 files whose metadata is set, copied or read from a photo, counted once for every started KB of metadata the file has then. A file's owner pays for what is read from a photo, and otherwise the user making the call pays. Reading the photos that an account already has when its files are first indexed is free.
- **Search**: $0.0002 per second the database works on a [`search()`](/FS/search/) or [`searchCounts()`](/FS/searchCounts/) call. That's a few milliseconds for a few hundred files. Counts in a library of over 100,000 files can take a few seconds.

For AI:

- A streamed response that stops before the model reports its token counts (an upstream error mid-stream, for example) is charged on an estimate of what was streamed. A request that produced no output is free.
- AI model rates can change. Check the [AI model directory](https://developer.puter.com/ai/models/) for current pricing.
- In-flight chat, image generation, video generation, text-to-speech, speech-to-text and voice-changer requests reserve the most they could cost until they finish, then settle at their real cost. If several expensive requests start at once and the balance can't cover all of them, the later ones fail with `402 insufficient_funds`; a per-second video is first shortened to what the balance still covers. Gemini Omni video is the exception. Its reservation is an estimate, because Google can return more output tokens than requested, and it settles at the tokens actually used even when they cost more (see [Video generation](#video-generation)).
- A chat request is priced before it runs, from an estimate of its prompt tokens that covers the messages, attachments and tool definitions. A balance that can't cover the prompt fails the request with `402 insufficient_funds`. A PDF in the request, or a PDF or text file in Puter storage sent to a Claude model, is estimated from its pages or text. The length of a document sent by URL isn't known before the model reads it, so the request reserves the model's full context window, and the charge is still for the tokens actually used. When the balance is close to the estimate, a request to a Claude or Gemini model is priced on the provider's own count of the prompt's tokens. The count has a 5-second timeout, and the request is priced on the estimate if the count fails. If the balance limits the reply of a Claude or Gemini request that isn't counted, `max_tokens` is capped as if the prompt were as large as it could be. A Claude request that sets `cache_control` reserves its prompt at the cache write rate, and a Gemini request with audio or video input reserves its prompt at the audio rate.
- A chat request that a Claude model declines can run again on another Claude model. Each run reserves and settles on its own, so only one run is reserved at a time. If the balance can't cover the next run, the response is the refusal. See [Refusal fallback](/AI/chat#refusal-fallback).

## Rate limits

All rate limits are rolling windows, counted per user, per app unless a scope is given.

### AI

Shared by chat, image generation, video, TTS, speech and OCR. Each interface and method has its own budget, so an image generation and a chat completion don't compete.

| Limit               | Paid | Free | Anonymous |
| ------------------- | ---- | ---- | --------- |
| Requests per 10 s   | 200  | 30   | 20        |
| Concurrent requests | 20   | 3    | 2         |

A chat completion counts as a concurrent request until the model finishes it, even if your app disconnects first, because the model keeps generating and the completion is still billed. That's at most 10 minutes after the disconnect.

When every provider for a chat model turns a request away with a rate limit, Puter waits as long as the provider asks, up to 10 seconds (1 to 1.5 seconds when it doesn't say), and tries once more. A request that would wait longer fails with `429 upstream_rate_limited`. See [Providers](/AI/chat/#providers).

| Input                                          | Limit            |
| ---------------------------------------------- | ---------------- |
| Text for `txt2speech()`                        | 3,000 characters |
| Gemini `instructions` for `txt2speech()`       | 3,000 characters |
| Audio for `speech2speech()`                    | 25 MiB           |
| Audio for `speech2txt()`, Gemini               | 10 MiB           |
| Image inlined in a chat message                | 5 MB             |
| Video URL in a chat message, Gemini models     | 20 MB            |
| File attached to a chat message, Claude models | 30 MB            |
| File attached to a chat message, OpenAI models | 5 MB             |
| Puter files per chat request                   | 1,500            |
| Puter files per chat request, combined size    | 128 MiB          |

An input over its limit is rejected before it reaches the model, as is an image URL that doesn't finish downloading within 30 seconds. A chat request with more Puter files than the limit fails with `400 bad_request`, and one whose Puter files are larger than the limit combined fails with `413 input_too_large`. In both cases no file is read and the model isn't called. Each attachment counts, even when several name the same file. A chat request to a Gemini model can include up to 4 video URLs. A video URL over a limit, or one that doesn't finish downloading within 30 seconds, isn't sent to the model, and the model is told the video couldn't be loaded. OCR input limits are under [OCR](#ocr).

A URL given as the audio for [`speech2txt()`](/AI/speech2txt/) or [`speech2speech()`](/AI/speech2speech/), or as the input for [`img2txt()`](/AI/img2txt/), has 60 seconds to finish downloading. A slower one fails with `400 bad_request`.

With `puter_output_path` set on [`txt2img()`](/AI/txt2img/) or [`txt2vid()`](/AI/txt2vid/), a result the model returns as a URL is downloaded into the file within 5 minutes and up to 256 MiB. A slower download fails with `504 upstream_timeout` and a larger one with `502 internal_error`. The generation is still charged.

The standard chat timeout is 10 minutes for a response to start, or to finish if it isn't streamed. Stream durations depend on the provider. Native Gemini applies the 10-minute timeout to the whole response, including streaming. Groq uses 60 seconds instead of 10 minutes. Mistral streams have no timeout of their own. If the caller disconnects, a stream that's still running gets 10 more minutes to finish, and is then stopped. See the [AI model directory](https://developer.puter.com/ai/models/) for model specifications.

GPT-6.2 Astra, GPT-6.2 Sol, and GPT-6.1 Terra have a 1,050,000-token context window and a maximum output of 128,000 tokens. Requests with more than 272,000 input tokens are charged at twice the input and cache rates and 1.5 times the output rate for the whole request.

Gemini 4 Carbon, Gemini 4 Hydrogen and Gemini 4 Neon accept text and images within a shared 1,048,576-token window and generate up to 65,536 tokens, including thinking.

MiniMax M4 has a 1,000,000-token context window and generates up to 262,144 tokens. GLM-5.4 on Z.ai, BytePlus and Mistral has a 1,000,000-token context window and generates up to 128,000 tokens.

A `gemini-4-argon` or `gemini-4-carbon` response that isn't streamed is capped at 32,768 output tokens, and a larger `max_tokens` is lowered to that cap. Streaming uses the model-directory limit.

Text-to-speech calls to AWS Polly, OpenAI, ElevenLabs, xAI, Speechify and Gemini time out after 2 minutes. xAI speech-to-text and voice-changer calls time out after 10 minutes, upload included. A call that times out before any audio or transcript comes back fails with `504 upstream_timeout`. A text-to-speech call to AWS Polly, OpenAI, ElevenLabs, xAI or Speechify that times out isn't charged. For Gemini, the 2 minutes cover the whole reply, audio included. For AWS Polly, the 2 minutes end when the response starts, and audio that stops arriving after that has no timeout. When no `voice` is given, AWS Polly looks one up first, and that lookup has its own 2-minute timeout.

A Speechify text-to-speech reply is capped at 64 MiB, an xAI speech-to-text reply at 32 MiB, and an ElevenLabs voice listing at 32 MiB. A larger reply fails with `502 upstream_failed` and isn't charged.

A Gemini text-to-speech reply is capped at 64 MiB, enough for the full audio budget. A readable Gemini text-to-speech reply is charged for the token usage it reports, even when it fails or returns no audio. A reply that times out or exceeds the cap reports no usage, so it is charged the full reservation and fails with `504 upstream_timeout` or `400 input_too_large`; split long text into shorter requests. Requests with an unreadable reply are not charged.

Every Gemini text-to-speech request reserves credit for the models' full published budget of 8,192 input tokens and 16,384 audio tokens, at the model's current rate. Each request also limits Gemini's output to 16,384 tokens. An incomplete reply fails with `502 upstream_failed`. If the reply is readable within the size and time limits, it is charged for the usage it reports. The reservation is the same for any `text` and `instructions`, in any language. A request fails with `402 insufficient_funds` unless your available credit covers the whole reservation, even when the text is short. When the request ends, the unused part is released and you're charged only for the usage Gemini reports. The reservation isn't a cap on the charge. If Gemini reports more tokens than its published limits, the charge follows the report.

Gemini speech-to-text first counts the audio's tokens, which times out after 30 seconds and reads at most 64 KiB of reply. The transcription itself times out after 10 minutes, upload and reply included. A transcript is limited to 8,192 output tokens and its reply to 2 MiB. A longer transcript or larger reply fails with `502 upstream_failed`. Gemini itself limits audio to 1 hour, or 30 minutes with word timestamps or speaker labels. Each request reserves the counted audio tokens plus 8,192 output tokens for up to 11 minutes.

The OpenAI- and Anthropic-compatible endpoints (`/puterai/openai/v1/*`, `/puterai/anthropic/v1/messages`) require a paid plan; a free account gets `402 subscription_required`. The same models are available to every account through `puter.ai.*` and `/drivers/call`, and the model catalogue endpoints are open to everyone.

Realtime sessions ([`puter.ai.realtime()`](/AI/realtime/), `/puterai/openai/v1/realtime`) require a paid plan, like the other OpenAI-compatible endpoints, and are capped at 20 open at once per account. An account without a plan gets an `error` event with code `subscription_required`. A session over the cap gets `rate_limit_exceeded`. Both close with 1008.

| Realtime transport limit | Value | Behavior at the limit |
| --- | --- | --- |
| Client JSON message size | 64 KiB, including reassembled fragments | Close 1009. |
| Upstream JSON message size | 4 MiB, including reassembled fragments | Close 1011. A response that hasn't reported its usage is billed the credit held for it. |
| Fragments per client message | 64 | Connection closes. |
| Buffered receive chunks from the client | 128 | Connection closes. |
| Event type length | 1–128 characters | Invalid client envelopes receive `invalid_event` and close with 1008. Invalid upstream envelopes close with 1011. |
| Client message rate | 100/s, burst 100 | Error `rate_limit_exceeded`, close 1008. Ping and pong frames count toward this allowance. |
| Client upload rate | 128 KiB/s, burst 64 KiB | Reads pause to refill the budget. More than 64 KiB of overdraft closes with `rate_limit_exceeded`. |
| Client events waiting for forwarding | 32 messages or 64 KiB | Error `rate_limit_exceeded`, close 1008. |
| Forwarding queue in either direction | Reads pause at 128 KiB. Admission stops above 192 KiB toward the provider and above 4 MiB plus 128 KiB toward the client. | A full queue closes with `rate_limit_exceeded`. |
| Client that stops reading | 30 seconds of paused upstream reads | Close 1008. |
| Pending usage records | 32 | Error `rate_limit_exceeded`, close 1013. Records already received are still billed. |
| Numeric usage fields | Finite, nonnegative, at most 1 billion | Invalid upstream usage closes with 1011. A `null` usage counts as none. |
| Session setup timeout | 15 seconds | Error `connection_timeout`, close 1011. |
| Upstream handshake timeout | 10 seconds | Close 1011. |
| Heartbeat interval | 30 seconds | A missing pong terminates the connection on the next heartbeat. |
| Credential cache and recheck | Cache 60 seconds, sweep every 15 seconds, at most 16 checks in parallel | Invalid credentials close with 1008. A check that fails at connection gets `internal_error` and closes with 1011. Once failures have continued for 60 seconds from the first failed lookup, the next failed check closes with `internal_error` and 1011. Subscription eligibility is checked independently on each sweep and after a plan invalidation. Revocation events close the affected credentials. Overlapping sweeps are skipped. |
| Session attempts per signature-verified credential | 60 per minute | Error `rate_limit_exceeded`, close 1008. |
| Pre-auth attempts | 120 per client IP and 600 per node per minute | Local memory admission runs before the WebSocket handshake and signature verification. Exceeding either rate returns HTTP 429. Client IP follows the configured proxy trust policy. The shared memory limiter caps its state at 10,000 keys with a 1-hour retention floor and a 60-second sweep. |
| Unauthenticated upgrade sockets, including closing sockets | 64 per node | Further upgrades receive HTTP 503. The slot is retained until successful admission or transport closure. |
| Authentication setups in progress | 64 per node | Further upgrades receive HTTP 503. |
| Presented credential | 8192 UTF-8 bytes | Longer or malformed credentials receive `invalid_api_key`. Unverified credentials allocate no distributed credential limiter state. Limiter lookup failures close with `internal_error` and 1011. |
| Credit held per transcription item | The selected model's budget for 8,000 audio input, 8,000 text input and 4,096 text output tokens, or 160 seconds for duration-priced models, at that model's cost factor. Before cost factors: `gpt-4o-transcribe` 10,896,000 micro-cents, `gpt-4o-mini-transcribe` 5,448,000, `whisper-1` 1,600,000, `gpt-transcribe` 1,200,000, and 10,896,000 for any other model | Two spare items are reserved before transcription configuration or audio is forwarded, and replenished as the provider commits items. Enabling `gpt-4o-transcribe` therefore holds 21,792,000 micro-cents, or $0.21792, before cost factors. A model change releases the spare items and reserves new ones at the new price. The hold is a budget rather than a cap on reported usage. |
| Transcription credit exhausted | When the account can't cover another item | Client reads pause while the session still holds items that may free credit. Once it holds none, error `insufficient_funds`, close 1008. |
| Pending transcription identity | 64 items, spare items included | Reaching the cap pauses client reads until items settle. Provider commits beyond the cap close the connection with `rate_limit_exceeded` and 1013, and bill unresolved work conservatively. Unresolved item identities are retained. |
| Transcription usage timeout | 30 seconds per committed item | Missing usage, transcription failure, or an upstream close bills the item's model budget before cost factors. A late or duplicate completion is ignored. |
| Transcription reservation lifetime | 90 seconds, renewed on the 30-second heartbeat | Credit stays held until accepted usage is recorded. Unused reservation credit is released when the connection ends. |
| Audio awaiting a commit acknowledgement | One held item per 160 seconds, at the session's input format | Counts all audio since the last commit or clear without turn detection, or only detected speech with server turn detection. Longer audio holds more items rather than closing the session. If the connection closes before the commit is acknowledged, each held item is billed. |
| Completed transcription identity history | 128 items | Recent duplicate commits are ignored. Pending identities have a separate lifetime. |
| Replacement attempts marked `purpose=handover` | 20 per credential per minute | This shared limit is checked before the general 60-attempt limit. A refused probe consumes no general attempt. Initial and dropped-session recovery attempts retain their general budget. |
| Credit held per response | 8,000 audio input and 4,096 audio output tokens at the session model's rates, plus every token the previous response read and wrote, priced as uncached audio input. Held until the response's usage is recorded | A session opens only if the account can cover one hold. A response the account can't cover gets `insufficient_funds`, close 1008, and is billed for what it generated. A response whose usage never arrives because the provider connection closed first is billed the full hold. |
| Restart notice (`puter.reconnect`) | At most once a minute per session | Repeated announcements within the minute aren't sent. |
| In-flight response drain at shutdown | 5 seconds | Close 1012. |
| Billing a response after the client disconnects | 5 seconds | The response is cancelled and billed for what it generated, including one that was requested but starts only after the disconnect. Pending input transcriptions share this settlement window. Audio whose commit was not acknowledged is committed during settlement. Accepted work without final usage is billed conservatively. A response that does not report its usage within the 5 seconds is billed the credit held for it. |

Send audio as a stream of small chunks. The message cap applies to text, configuration, tool output, and audio alike.

The [`puter.ai.realtime()`](/AI/realtime/) SDK also applies these limits before sending or retaining data.

| Conversation SDK limit | Value | Behavior at the limit |
| --- | --- | --- |
| Text per helper call | 8192 characters | Throws `input_too_large`. |
| Instructions | 8192 characters | Rejects with `invalid_argument`. |
| Voice identifier | 128 characters | Rejects with `invalid_argument`. |
| PCM chunk | 12000 samples at 24 kHz, or 500 ms | Throws `input_too_large`. |
| Native JSON traversal | Depth 16, 2048 visited values, 2048 array entries or object fields | Throws `input_too_large` before serialization. |
| Outbound buffered data | 128 KiB for audio, 192 KiB for other events | Throws `queue_full`. The built-in microphone drops the chunk instead. |
| Incoming server event | 4 MiB of UTF-8 | The conversation closes with code 4009 and doesn't reconnect. |
| Pending acknowledgments | 8 | Rejects with `operation_in_progress`. |
| Concurrent configuration updates | 1 | Rejects with `operation_in_progress`. |
| Authentication and provider acknowledgment timeout | 10 seconds | Rejects preparation or the pending operation. |
| Session creation timeout | 20 seconds | Rejects `connect()` with `operation_timeout`. |
| Browser media initialization timeout | 10 seconds, not counting the permission prompt | Rejects with `media_timeout` and releases resources. |
| Capture chunk duration | 20 ms | AudioWorklet sends 480 PCM16 samples per chunk. |
| Unacknowledged capture chunks | 25, or 500 ms | Further chunks are dropped until the page catches up. |
| Queued playback | 300 seconds | Further audio for the reply is dropped and `queue_full` is reported once. |
| Connection and reconnection attempts | 10, backing off from 500 ms to 10 seconds, each delay randomized between half and one and a half times its value | Initial transient failures retry through the original connection Promise. Terminal credential, model, funds, normal-close and oversized-event failures stop retries. An established conversation closes with the original close code after retries are exhausted. |
| Replacement session after a restart notice | Opened within 3 seconds of the notice, then retried from 1 second, backing off to 10 seconds, each delay randomized between half and one and a half times its value. Settings on a held replacement are acknowledged within 3 seconds. | The current session keeps working until the conversation switches or the server closes it. Probes stop after 3 attempts or 30 seconds. Conversations sharing one SDK instance and credential share a budget of 20 probes per minute. Dropped-session recovery uses its separate attempt loop. A refusal that retrying cannot fix stops the probes. |
| Offline wait while reconnecting | 2 minutes per reconnection, in browsers that report being offline | Attempts continue after the wait. |
| Context restored after a reconnection | The 40 most recent restorable items, 48 KiB in total | Restoration uses a contiguous suffix of restorable items. If the newest item exceeds the byte budget, the suffix is empty. Omitted items fire a nonfatal `context_trimmed` event with `omittedItems`. `context_restore_failed` is reserved for a provider refusal or a failed send. Text, function arguments and function results are preserved without truncation. |
| Remembered canceled responses | 32 | Older response IDs are evicted from the suppression set. |


`/puterai/anthropic/v1/messages/count_tokens` has its own budget of 120 requests per minute per user, with no concurrency limit, and is not charged.

Chat requests accept JSON bodies up to 128 MiB (134,217,728 bytes), including `text/plain;actually=json` bodies. That covers `puter-chat-completion` calls through `/drivers/call`, which `puter.ai.chat()` uses, and POSTs to `/puterai/openai/v1/*`, `/puterai/anthropic/v1/messages` and `/puterai/anthropic/v1/messages/count_tokens`. A body over 50 MiB needs a `Content-Length` header and a credential that can be read before the rest of the body. That is a token in the `Authorization` or `x-api-key` header, a session cookie, or an `auth_token` that is the first field of the body, which is where Puter.js sends it. An `auth_token` after other fields isn't read until the body is, so it only works up to 50 MiB. Larger bodies, and bodies over 50 MiB for other drivers, return HTTP 413. One account can have up to 128 MiB of these large bodies in flight at once; past that, requests get `429` with `Retry-After`. A server handling too many large bodies at once returns `503` with `Retry-After`. Retry either after the given number of seconds. Other routes accept JSON bodies up to 50 MiB. A JSON body in a charset other than UTF-8 is accepted up to 1 MiB. A JSON body over 32 KiB can nest arrays and objects up to 10,000 levels deep, and deeper nesting returns HTTP 400.

Claude's server-executed tools are clamped so a request can't reserve an unbounded amount of credit:

| Tool | Limit |
| ---- | ----- |
| Web search / web fetch `max_uses` | Defaults to 10 when omitted; capped at 20. |
| Advisor `max_uses` | Defaults to 3; capped at 10. |
| Advisor `max_tokens` | Defaults to 16,384; capped at 32,768. |

A web search is metered at a flat per-request rate in addition to the tokens it reads back; an advisor call is metered under the named advisor model's own rates (an advisor model outside the catalog is priced at the most expensive entry, never left unpriced).

### Image generation

`puter.ai.txt2img()` returns one image per call. These limits apply on top of the AI limits above:

| Provider | Limit |
|----------|-------|
| All | Up to 16 reference images; more fails with `bad_request`. A reference given as a URL is fetched with a 30-second timeout and capped at 30 MB. |
| xAI | Up to 5 reference images; more fails with `bad_request`. |
| Together | Image routes are excluded because they require third-party data sharing; generation fails before any upstream call. |
| Cloudflare | Output dimensions are clamped per side: FLUX.2 256–1920; Lucid Origin 64–2500; Phoenix 64–2048. Schnell is fixed at 1024×1024. One reference image on FLUX.2 models. Steps: Schnell 1–8; Lucid Origin 1–40; Phoenix and FLUX.2 Dev 1–50; Klein exactly 4. A call times out after 5 minutes and fails with `504 upstream_timeout`. A reply over 64 MiB fails with `502 upstream_failed`. Neither is charged. |
| Replicate | At most 10 references, or the model's lower limit; FLUX 1.1 Pro accepts one. Each fetched reference is capped at 30 MB. Riverflow accepts at most two fonts. Native options follow each model's schema. For other models with width/height controls, dimensions round to multiples of 8 and clamp to the schema bounds (64–4096 per side if none are given). A call has 10 minutes for its predictions, which are polled every 2 seconds. A prediction that a model's safety checker rejects is run again up to two more times when no `seed` is set. Cancellation cleanup polls for up to 30 seconds, plus an in-flight request. Network timeouts: 90 seconds for creation, 30 seconds for other requests. |
| BytePlus | Pro: 10 references; other Seedream models: 14. |
| Gemini | Nano Banana 3 supports 1K, 2K, 4K and 8K output. A call times out after 5 minutes and fails with `504 upstream_timeout`. It isn't charged. |
| BytePlus explicit output size | Pro: 921,600–4,624,220 total pixels. Lite and 4.5: 3,686,400–16,777,216. 4.0: 921,600–16,777,216. All require integer dimensions and an aspect ratio between 1:16 and 16:1. Sizes under 921,600 total pixels are treated as aspect-ratio hints, not exact sizes. |

See [`txt2img()`](/AI/txt2img) for provider-specific options and supported models.

### Video generation

[`puter.ai.txt2vid()`](/AI/txt2vid) waits up to 14 minutes for a clip. These limits apply to Gemini Omni (`gemini-omni-1.1-flash` and `gemini-omni-1.2-flash`) on top of the AI limits above:

| Limit | Value |
|-------|-------|
| Prompt | 4,000 characters |
| Starting image | One PNG, JPEG or WebP image, 5 MiB. A URL is fetched with a 30-second timeout |
| Source video (`inputVideo`) | One MP4, QuickTime or WebM video, 32 MiB and 10 seconds, or 1 MiB as a `data:` URI. A URL is fetched with a 60-second timeout |
| Input tokens, prompt and image or video together | 131,072 |
| Requested output tokens | 65,536 |
| Input token count | 30-second timeout, 64 KiB reply |
| Generation | 14-minute timeout, reply and clip included. 64 MiB reply |
| Reservation | Counted input tokens, plus 173,760 video tokens and 65,536 text and thinking tokens, about $3.63 plus input. A source video isn't counted and adds 16,000 input tokens, about $0.02. Held for up to 15 minutes |

A longer prompt, a larger image or video, or input over the token limit fails with `bad_request` (`413 input_too_large` for an image over 5 MiB, a video over 32 MiB, or a `data:` URI video over 1 MiB) before generation starts. A source video over 10 seconds fails with `400 upstream_bad_request` from Google. A reply over 64 MiB fails with `502 upstream_failed`, and a generation that runs past 14 minutes fails with `504 upstream_timeout`. Neither is charged.

The reservation is a conservative estimate based on verified generation usage, not a maximum charge. Google can return more output than the requested 65,536 tokens, and the charge is for the input, video, output and thinking tokens Google reports, even when that's more than the reservation. A reply that reports token usage is charged for it even when the reply failed or has no usable clip.

Kling 4.0 and 4.0 Flash accept a prompt of up to 26,000 characters in English or 11,000 in other languages, and generate 3 to 30 seconds or 3 to 20 seconds respectively. A prompt that mixes English with another language is within the limit when its English characters divided by 26,000 plus its other characters divided by 11,000 come to 1 or less. A prompt over 26,000 characters fails with `bad_request`, and Kling rejects a shorter prompt that is over the limit for its language with `upstream_bad_request`. Neither is charged. Kling 4.0 supports 720p and 1080p, and Flash supports 720p. Each call to Kling times out after 60 seconds, and a job is polled every 5 seconds.

MiniMax video models take a prompt of up to 7,000 characters (H3 models) or 2,000 (Hailuo models), and up to 5 images as frames and references together (2 on H3 Max and Hailuo 02, 1 on Hailuo 2.3 and 2.3 Fast). Hailuo 2.3 Fast requires a first-frame image. Hailuo 02 supports first and last frames together at `768p` or `1080p`, and a first frame alone at `512p`. MiniMax fetches an image URL itself, and a Puter file is sent inline. Each call to MiniMax times out after 60 seconds, and a job is polled every 5 seconds.

FLUX 3 on Together AI takes a source video (`inputVideo`) of up to 32 MiB as a Puter file, or up to 1 MiB as a `data:` URI. A larger one fails with `413 input_too_large` before the job starts. A Puter file is passed to Together AI as a link that works for 19 minutes, and a URL is passed as is. Together AI fetches either one.

### Puter file media inputs

Image and video inputs to [`txt2img()`](/AI/txt2img/) and [`txt2vid()`](/AI/txt2vid/) can name files in the user's Puter filesystem:

| Limit | Value |
|-------|-------|
| Image files per request | 32 |
| Image files per request, combined size | 32 MiB |
| Image file formats | PNG, JPEG, WebP or GIF |
| Source video file | See the model's source video limits above |

puter.js uploads a `Blob`, a `File` or a `data:` URI over 1 MiB to a temporary Puter file for the call. It counts against the user's storage until puter.js deletes it after the call.


### Provider model monitoring

The provider model monitor checks catalogs every 30 minutes. Each scan reads at most 1,000 pages and 20,000 distinct model IDs per configured catalog. Each page request times out after 15 seconds and accepts at most 8 MiB. A complete snapshot is limited to 350 KiB. A failed or incomplete scan preserves the previous snapshot.

### Chat service speed catalogs

OpenRouter speed endpoint catalogs are cached for 15 minutes, with at most 256 model entries per backend process. A catalog fetch times out after 10 seconds and accepts at most 2 MiB. Failed fetches are remembered for 30 seconds. If no usable speed offering is available, the request uses standard service.

### Remote chat image inlining

For chat providers that require remote image URLs to be inlined (currently Moonshot):

| Limit | Value |
|-------|-------|
| Remote images per request | 20 |
| Concurrent image fetches per request | 4 |
| Image bytes | 5,000,000 bytes per image |
| Fetch timeout, including the body | 30 seconds per image |

Excess images and failed fetches become text error parts. Remote bodies are stopped
as soon as the byte cap is exceeded. Oversized AI file inputs return
`413 input_too_large`; this does not indicate a storage quota failure.

### OCR

`puter.ai.img2txt()` input limits apply in addition to the shared AI limits above:

| Provider | Limit |
|----------|-------|
| AWS Textract | 10 MB per input. JPEG, PNG, TIFF, or a single-page PDF. |
| Mistral | 50 MB per input. PDFs up to 1,000 pages. |

`File`, `Blob` and data URI inputs are checked by the SDK before upload: 10 MB for Textract, and 36 MB when a Mistral model or provider is named, since the base64 upload must fit the 50 MB request body. URLs and Puter paths are read up to the provider's limit and rejected with `413 input_too_large` beyond it. See [`img2txt()`](/AI/img2txt) for models and options.

A request to AWS Textract times out after 2 minutes, upload and reply included. A call that times out fails with `504 upstream_timeout` and isn't charged. A Puter file that Textract can't read from storage is sent again as an upload, which has its own 2 minutes.

Before the provider runs, the balance must cover every page the call can be billed for, or it fails with `402 insufficient_funds`. A PDF counts its own pages, or only the `pages` selected when that is fewer. A document whose pages can't be counted, such as a DOCX or an encrypted PDF, counts 1,000 pages, or only the `pages` selected. When the balance can't cover that, only as many of its first pages as the balance covers are read, and only those count. An image, and any Textract input, counts as one page. That amount is reserved while the call runs; the charge is for the pages actually processed.

### Key-value store

<div class="info">KV sharing is in beta. Method shapes, limits, and behavior may change between releases.</div>

| Limit                           | Paid | Free | Anonymous |
| ------------------------------- | ---- | ---- | --------- |
| `get` / `set` / etc. per 10 s   | 400  | 400  | 200       |
| `list` (prefix scan) per minute | 240  | 120  | 60        |
| Concurrent calls                | 30   | 15   | 8         |
| Concurrent `list`               | 5    | 3    | 2         |

Calls through [share handles](/KV/share/) into one user's data for one app also spend a budget that every holder of those shares draws from, the same on every plan. All the holders together can spend 15,000 units per 10 seconds, and one holder at most 3,750 of them, so one busy holder can't use up the budget for the others. The budget counts storage use, so large entries and big listings spend more. A read spends about 1 unit for every 8 KB read, with each entry rounded up to 4 KB. A write spends 3 units for every 1 KB of each entry written. Every call spends at least 1 unit. So a `get()` of a small entry spends 1 unit, a `set()` of a value up to 1 KB spends 3, and a `list()` page that reads 1 MB spends 128. Past the holder's part or the total, calls through those shares fail with `too_many_requests` until older calls leave the 10-second window. The owner's own calls don't count, with or without a handle. How many shares an account can make and hold is listed under [Events](#what-an-account-can-hold).

Sizes are the same for every account:

| Size                      | Limit                                     |
| ------------------------- | ----------------------------------------- |
| Key                       | 1 KB                                      |
| Key, through a share handle | 768 bytes (UTF-8)                       |
| `list()` pattern, through a share handle | 768 bytes (UTF-8)            |
| Value                     | 399 KB (408,576 bytes)                    |
| Stored entry (key and value) | 400 KB                                 |
| Any number inside a value | ±9,007,199,254,740,991 (2<sup>53</sup>−1) |
| Path nesting (`add`/`update`/`incr`/`decr`/`remove`) | 31 levels |
| Path segments in one call, all paths together | 1,500 |
| Nesting depth of a value, counting its path | 32 levels |

A key or value over its size limit is rejected. A value is measured as JSON. The stored entry counts its key too, and a value with many small elements, such as a long array of single digits, takes more room stored than it does as JSON, so it can reach the 400 KB stored limit below 399 KB of JSON. A key you pass with a share handle is relative to the handle, and its 768-byte limit stays the same whatever the length of the shared prefix. An empty key or a longer one is refused with `kv_handle_key_invalid`, and so is a longer `list()` pattern.

A number out of range isn't rejected. It's stored clamped to the bound, and `NaN` is stored as `null`, as `JSON.stringify()` does. This applies at any depth inside an object or array. Store values that must stay exact past 2<sup>53</sup>, such as large ids or running totals, as strings.

A path such as `a.b.c` may chain at most 31 levels, and one call's paths at most 1,500 segments together. All of a call's paths go into one write of limited size, so in practice a call fits about 140 short paths (about 60 for `incr` and `decr`), fewer when the paths are long. A value nests at most 32 levels deep. The stored value is the first level, and each object or array inside it, or path segment above it, adds one. So `{ a: { b: 1 } }` stored with `set()` is 3 levels deep, and written by `update()` at `x.y` it's 5. With `add()`, the list it appends to counts as one more level. Past any of these, the call rejects with `bad_request`.

Each call is also capped, the same for every account:

| Per call                    | Limit |
| --------------------------- | ----- |
| Keys in one `get()`         | 1,000 |
| Items in one batch `set()`  | 1,000 |
| `limit` on `list()`         | 1,000 |
| `offset` on `list()`        | 5,000 |

A `get()` or batch `set()` over its cap, or an `offset` over 5,000, is rejected with `bad_request` and nothing is read or written. A `limit` over 1,000 is lowered to 1,000, and the page's `cursor` picks up from there.

Internal metering reads check up to 20 counters in Redis concurrently per call. Store-backed metering reads make up to 3 attempts when a flush overlaps the read. Each metering flush writes up to 20 counters concurrently.

### Filesystem

Per minute unless stated:

| Operation                                 | Paid  | Free  | Anonymous |
| ----------------------------------------- | ----- | ----- | --------- |
| `stat`                                    | 1,200 | 600   | 300       |
| `readdir`                                 | 600   | 300   | 120       |
| `readdir` burst (per 10 s)                | 120   | 60    | 30        |
| `read`                                    | 600   | 300   | 120       |
| `write`                                   | 300   | 120   | 30        |
| Multipart upload calls                    | 2,400 | 1,200 | 600       |
| Mutations (mkdir/rename/delete/move/copy) | 1,200 | 900   | 600       |
| Mutations, sustained (per hour)           | 6,000 | 3,000 | 1,800     |
| Name search by an app without `path`      | 60    | 30    | 10        |
| `space()`                                 | 60    | 30    | 15        |
| Sign a URL                                | 300   | 150   | 60        |
| Set a file's thumbnail                    | 120   | 60    | 30        |
| [`getMetadata()`](/FS/getMetadata/), shared with `stat` | 1,200 | 600 | 300 |
| [`setMetadata()`](/FS/setMetadata/), counted as Mutations | 1,200 | 900 | 600 |
| [`scanMetadata()`](/FS/scanMetadata/), shared with other helper calls | 120 | 60 | 30 |
| [`search()`](/FS/search/) | 300 | 150 | 60 |
| [`searchCounts()`](/FS/searchCounts/), shared with [`search()`](/FS/search/) calls that set `includeTotal` | 120 | 60 | 30 |
| [`listVersions()`](/FS/listVersions/) | 300 | 120 | 60 |
| [`read()`](/FS/read/) with `version`, counted as `read` | 600 | 300 | 120 |
| [`restoreVersion()`](/FS/restoreVersion/), counted as `write` | 300 | 120 | 30 |

| Concurrency | Paid | Free | Anonymous |
| ----------- | ---- | ---- | --------- |
| `read`      | 10   | 5    | 3         |
| `write`     | 15   | 6    | 3         |
| Search      | 5    | 2    | 2         |
| [`setMetadata()`](/FS/setMetadata/) | 8 | 4 | 2 |
| [`searchCounts()`](/FS/searchCounts/) | 5 | 2 | 2 |

| Limit | Value | Scope |
| ----- | ----- | ----- |
| Uploads in progress | 10,000 | Per user, all apps |
| Path length | 4,096 characters | Per path |
| Files in one [`setMetadata()`](/FS/setMetadata/) | 500 | Per request |
| Metadata on the files of one [`setMetadata()`](/FS/setMetadata/) together, after the change | 25,000 values and 4 MB | Per request |
| Metadata on one file | 100 fields, 32 KB, 300 values, and 15,000 characters of different words | Per file |
| Metadata text value | 2,000 characters | Per value |
| Metadata list value | 200 strings of 128 characters each | Per value |
| Fields read from a photo's own XMP properties | 30 | Per file |
| Items in one [`search()`](/FS/search/) page | 200 (50 by default) | Per request |
| [`searchCounts()`](/FS/searchCounts/) fields | 10, with 50 values each | Per request |
| Shared items that [`search()`](/FS/search/) without `path` looks in | 100, folders counted with everything inside them as one, split equally between the people who shared them | Per request |
| Time spent counting, for [`searchCounts()`](/FS/searchCounts/) or `includeTotal`. What isn't counted by then is left out | 5 s | Per request |
| Expiry of a [link without an account](/FS/share/#links-that-work-without-an-account) | 366 days | Per link |
| Opening a link without an account and listing its folders | 3,000/min | Per link, all visitors |
| Previews and downloads through a link without an account | 6,000/min, 200 at once | Per link, all visitors |
| Words that count in a [`search()`](/FS/search/) query | 20, in up to 1,000 characters | Per request |
| [`search()`](/FS/search/) conditions | 20 keys, 100 values each and 200 in all, 2,000 characters per value | Per request |
| File or folder name length | 767 characters | Per name |
| Entries in one `readdir` response | 10,000 (1,000 per page by default when paginated or `recursive`) | Per request |
| Entries in one `readdir` page with `customMetadata` | 1,000 | Per request |
| Metadata in one `readdir` or [`search()`](/FS/search/) page. The page ends early and `cursor` goes on from there | 4 MB | Per request |
| Levels a `recursive` `readdir` descends | 10 | Per request |
| Files and folders in one `startBatchWrite`, `completeBatchWrite` or `batchWrite` | 500 | Per request |
| Paths in one `delete()` | 500 | Per request |
| Directory copies with `overwrite: true` in progress | 1. A second copy waits up to 5 s, then gets `409 conflict` | Per destination path |
| Entries in one `/sign` request | 500 | Per request |
| Part numbers in one `signMultipartParts` | 10,000 | Per request |
| Legacy `/batch` request | 256 multipart parts (fields and files combined) or 256 JSON operations, 64 files, 100 MiB per file, 1 MiB per field, 256 MiB in total | Per request |
| Signed-URL reads | 3,000/min | Per network |
| Signed-URL writes | 600/min | Per network |
| Signed-URL write body | 1 file, 5 GiB per file, 16 fields, 64 KiB per field, 5 GiB + 2 MiB total | Per request |
| Signed-URL concurrent requests | 60 | Per network |
| Stored thumbnail | 256 KiB. The file is saved without a larger one | Per file |
| Thumbnail read URLs | Valid for at least 6 days and 23 hours, refreshed hourly | Per URL |
| `getReadURL()` (shared with all access-token creation) | 20/hour | |
| `revokeReadURL()` | 60/min | |
| File download whose client stops reading | Closed after 2 minutes without reading | Per request |
| File up to 128 MiB streamed in a multipart `batchWrite` request, or sent in a WebDAV `PUT` with a `Content-Length`, whose client stops sending | Fails with status `408` when less than 32 KiB arrives in 15 seconds. `batchWrite` answers with the code `client_upload_stalled`, WebDAV with a plain-text message. No file of the request is saved | Per file |
| File downloaded by [`showSaveFilePicker()`](/UI/showSaveFilePicker/) from a URL | 100 MiB, stopped after 60 s without data | Per call |

Non-write operations (mkdir/shortcut/move/delete) inside a legacy `/batch` request also count against the Mutations limits above.

A request over one of the per-request caps fails as a whole before any item is processed, with `400 bad_request` (`413` for legacy `/batch`, `400 metadata_too_large` for what the files of one `setMetadata()` hold). `puter.fs.upload()` already splits larger uploads into requests of 500. A signed-URL write body over its cap fails with `413` and leaves the file as it was.

An upload is in progress from `startWrite`/`startBatchWrite` (which `puter.fs.upload()` and `puter.fs.write()` use) until it completes, is cancelled, or expires. The count includes uploads by collaborators into the account's folders. Over the limit, new uploads fail with `429 too_many_requests` until some finish.

The Puter desktop makes PDF upload thumbnails locally within these budgets. Going over one skips the preview; the upload itself is unaffected. An Illustrator file that holds a PDF of its artwork is rendered the same way, within the same budgets.

| PDF thumbnail | Limit |
| --- | --- |
| Input PDF size | 20 MiB |
| PDF renderers per desktop page | 1 at a time |
| Preparation per upload, including queued PDFs | 5 seconds from the first eligible PDF |
| Renderer lifetime per PDF, including loading and cleanup | 4 seconds |
| Embedded image | 16,777,216 pixels |
| Intermediate canvas area | 4,194,304 pixels |
| Image resize budget passed to PDF.js | 16 MiB |
| Output | First page, at most 128 × 128 pixels, aspect ratio preserved |
| Thumbnail payload | 256 KiB |
| Thumbnail transfer | 5 seconds each |

The Puter desktop makes a PSD or PSB upload thumbnail from the preview image stored in the document, within these budgets. For a document saved without a preview, the desktop scales down the document's merged image, which it can read from RGB and grayscale documents with 8 or 16 bits per channel. A document over a budget, or one with neither image, keeps its file icon.

| PSD thumbnail | Limit |
| --- | --- |
| Data read from the document to find the preview | 1 MiB |
| Stored preview size | 1 MiB |
| Data read from the document to scale down its merged image | 16 MiB |
| Output | At most 128 × 128 pixels, aspect ratio preserved |

The Puter desktop makes a Word document, spreadsheet, or presentation upload thumbnail from the first-page thumbnail stored in a DOCX, XLSX, or PPTX, within these budgets. For a DOCX saved without one, the desktop draws the first page from the document's text, styles, tables, and pictures. For a DOC, the desktop draws the first page from the document's text. For an XLSX saved without one, the desktop draws the top-left corner of the first visible worksheet, with its cell text, fills, column widths, and row heights. For a PPTX saved without one, the desktop draws the first slide from its background, shapes, pictures, and text, placed and styled as the slide, its layout, and its master say. A document over a budget keeps its file icon, or is drawn without the content over the budget. An encrypted document, or one with a blank first page, sheet, or slide, keeps its file icon.

| Word, spreadsheet, and presentation thumbnail | Limit |
| --- | --- |
| Documents read per upload | 1 at a time |
| Preparation per upload, including queued documents | 5 seconds from the first document |
| Data read from the document to find its parts, and to read the text of a DOC | 4 MiB |
| Stored thumbnail size | 1 MiB |
| XML read from each part of a DOCX, XLSX, or PPTX, after decompression | 1 MiB |
| Text laid out from a Word document | 16,384 characters |
| Pictures drawn from a DOCX | 4, each up to 4 MiB and 16,777,216 pixels |
| Pictures drawn from a PPTX | 8, each up to 4 MiB and 16,777,216 pixels |
| Shapes read from each of a slide, its layout, and its master | 256 |
| Text laid out from each of a slide, its layout, and its master | 4,096 characters |
| Area drawn from a worksheet | 480 × 480 points, from at most 128 rows and 64 columns |
| Text drawn from a cell | 256 characters |
| Output | First page, sheet, or slide, at most 128 × 128 pixels, aspect ratio preserved |

The Puter desktop makes an upload thumbnail for a Pages, Numbers, Keynote, OpenDocument, or Sketch file from the preview stored in it, and for an EPUB from its cover, within these budgets. A file with no stored preview, or one over a budget, keeps its file icon. These files are read in the same queue as Word documents, spreadsheets, and presentations, under the same preparation limit.

| Stored preview thumbnail | Limit |
| --- | --- |
| Data read from the file to find its entries | 4 MiB |
| Stored preview or cover | 8 MiB and 16,777,216 pixels |
| XML read from each of an EPUB's container and package document, after decompression | 1 MiB |
| Output | At most 128 × 128 pixels, aspect ratio preserved |

The Puter desktop makes a HEIC or HEIF photo upload thumbnail with the browser's own decoder where it has one, as Safari does. In other browsers the desktop reads the photo's stored thumbnail, or else the photo itself, and decodes it with the device's HEVC video decoder, within these budgets. A photo over a budget, or one on a device with no HEVC decoder, keeps its file icon.

| HEIC thumbnail | Limit |
| --- | --- |
| Photos decoded per upload | 1 at a time |
| Preparation per upload, including queued photos | 10 seconds from the first photo |
| Decoding one photo | 2 seconds |
| Index read from the photo | 1 MiB |
| Coded data read from the photo | 16 MiB |
| Photo or tile size | 16,777,216 pixels |
| Tiles in a photo stored as a grid | 64 |
| Output | At most 128 × 128 pixels, aspect ratio preserved |

The Puter desktop makes an audio upload thumbnail from the cover art stored in the tags of an MP3, FLAC, M4A, or M4B file, within these budgets. A file with no cover, or one over a budget, keeps its file icon.

| Audio thumbnail | Limit |
| --- | --- |
| Audio files read per upload | 1 at a time |
| Preparation per upload, including queued files | 5 seconds from the first audio file |
| Data read from the file to find the cover | 1 MiB |
| Stored cover size | 16 MiB |
| Output | At most 128 × 128 pixels, aspect ratio preserved |

The Puter desktop makes a video upload thumbnail from one frame of an MP4, MOV, M4V, or WebM file, using the browser's video player, within these budgets. A video the browser can't play, or one over a budget, keeps its file icon.

| Video thumbnail | Limit |
| --- | --- |
| Videos loaded per upload | 1 at a time |
| Preparation per upload, including queued videos | 5 seconds from the first video |
| Loading one video and reaching the frame | 4 seconds |
| Frame | One tenth of the way into the video, at most 10 seconds in |
| Output | At most 128 × 128 pixels, aspect ratio preserved |

The Puter desktop makes a text file upload thumbnail from the start of a JavaScript (`.js`, `.mjs`, `.cjs`), CSS, JSON, CSV, Markdown (`.md`, `.markdown`), text (`.txt`), YAML (`.yml`, `.yaml`), or HTML (`.html`, `.htm`) file, within these budgets. For a JavaScript, CSS, or JSON file, the desktop draws the first lines of the file in a fixed-width font, with comments, strings, keywords, and numbers in different colors. A JSON file written on one line is drawn indented, with one value per line. For a YAML or HTML file, the desktop draws the first lines the same way in one color, and an HTML file shows its markup. For a text file, the desktop draws the first lines in a fixed-width font in one color, and wraps long lines. For a CSV file, the desktop draws the first rows and columns as a spreadsheet, with gridlines. For a Markdown file, the desktop draws a page with the file's headings, paragraphs, lists, quotes, code blocks, and tables. A file still queued when the preparation time runs out keeps its file icon. A file with no text to draw keeps its file icon too.

| Text file thumbnail | Limit |
| --- | --- |
| Files drawn per upload | 1 at a time |
| Preparation per upload, including queued files | 2 seconds from the first file |
| Data read from the file | The first 16 KiB |
| Output | At most 128 × 128 pixels, aspect ratio preserved |

The Puter desktop also makes a thumbnail for a file in the user's own folders that has none, such as a file an app wrote or saved over, when the file comes into view. It downloads the file and reads it the same way as an upload, within the budgets above and these. For a text file that gets a thumbnail, it downloads only the first 16 KiB, and the file size limit doesn't apply. A picture is downloaded only in a format every browser draws, which is PNG, JPEG, GIF, WebP, BMP, AVIF, SVG, or ICO. The downloads count toward the account's egress. A file saved over gets a new thumbnail once it's done changing, and shows its old one until then. A file over the size limit keeps its file icon. A file that gives no thumbnail keeps its file icon and isn't downloaded again until it changes. A file skipped because of another budget is tried again after the page reloads.

| Missing thumbnail | Limit |
| --- | --- |
| File size | 20 MiB |
| Files downloaded at a time | 1 |
| Files started per minute | 20 |
| Data downloaded per page load | 100 MiB |
| Wait after the file was last saved | 3 seconds |
| Old thumbnail shown while the new one is made | At most 10 seconds |
| Pause after a `429` response or a failed connection | 60 seconds |

### Permissions

| Limit | Value |
| ----- | ----- |
| Grant / revoke calls | 60/min |
| Permissions per grant, revoke, or access-token request | 16 |
| `extra` / `meta` on a grant or access-token permission | 4 KiB each |
| Filesystem entries one `create` grant may create per request | 4 |
| Path depth a `create` grant may create below the home directory | 16 components |

The last two apply to an `fs:` permission request for a path that doesn't exist yet, which is [created on approval](/Perms/request/#creating-a-path-on-request) along with any missing parent directories, unless `create: false` is passed.

### WebDAV

| Limit | Value | Scope |
| ----- | ----- | ----- |
| Requests | 600/min | Per network |
| Concurrent requests | 10 | Per network |
| Failed sign-ins | 10 per 15 min | Per account being signed into |
| Failed sign-ins | 50 per 15 min | Per IP address |
| Wrong passwords | 20/hour, 50/day | Per account being signed into |
| Wrong two-factor codes | 10 per 30 min | Per account being signed into |
| Lock timeout | Up to 1 hour | Per lock |

Successful sign-ins don't count. Over either sign-in limit, `dav` answers `429` until the window passes, even for the right password, so a client retrying a stale password keeps itself locked out: fix the password, then wait. This only affects `dav`; the desktop, the API and `puter.auth` keep working.

Wrong passwords on `dav` have a per-account limit of their own. Once either window is spent, a password sign-in on `dav` answers `429` whatever the password, until the window passes or the password changes. An IP address that has already signed in to the account on `dav` with its current password can still sign in, and an account with no email address is never held by this limit. A sign-in refused this way counts toward the per-IP failed sign-in limit only. Wrong passwords on `dav` don't count toward the account's [wrong-password limit](#sign-in) for signing in to Puter, but while that limit is spent, `dav` answers `429` the same way.

On an account with two-factor authentication, the 6-digit code after the password counts toward the account's [wrong two-factor code limit](#sign-in), which the sign-in screen uses too. While that limit is spent, `dav` answers `429` for every code, and so does the sign-in screen. A code that `dav` accepted in the last 30 seconds is the exception. It's accepted again with the same password, without being checked or counted, so a client that sends many requests at once isn't refused. A new password or a new authenticator ends this.

A password sign-in on `dav` runs the same checks as the sign-in screen, at most once a day per account and IP address. If a check asks for a verification step, such as confirming a phone number, `dav` answers `403` until the step is done in the Puter desktop.

A `LOCK` gets the `Timeout` the client asks for, up to 1 hour, and the response states the timeout granted. Refresh the lock before it runs out to keep it. A lock stops blocking others when the user who took it loses write access to the item. The item's owner can also clear a lock someone else took: `PROPFIND` on the item gives its owner the token to send with `UNLOCK`.

For long-lived mounts, sign in with a `-token` username and an API token as the password. That skips the per-account sign-in limit, and the token can be revoked from the dashboard without changing the account password.

### Sign-in

These apply to signing in to Puter itself, through the sign-in screen or [`puter.auth.signIn()`](/Auth/signIn/).

| Limit | Value | Scope |
| ----- | ----- | ----- |
| Password sign-in requests | 10 per 15 min | Per network |
| Password sign-in requests | 50 per 15 min | Per IP address |
| Checks of which sign-in an email address uses | 300 per 15 min | Per IP address |
| Sign-in requests through a provider (Google, Apple, Microsoft) | 30/min | Per network |
| Sign-in requests through a provider (Google, Apple, Microsoft) | 120/min | Per IP address |
| Wrong passwords | 20/hour, 50/day | Per account being signed into |
| Wrong two-factor or recovery codes | 10 per 30 min | Per account being signed into |
| Wrong email confirmation codes | 10/hour, 20/day | Per account |
| Email confirmation code lifetime | 1 hour from when it was sent | Per code |
| Response time of a sign-in provider (Google, Apple, Microsoft) | 10 s, then that sign-in fails | Per call to the provider |

Only wrong passwords and wrong codes count toward the per-account limits; a right one costs nothing. A sign-in through a provider makes two requests, one when it starts and one when the provider sends the browser back.

- **Wrong passwords.** Once either window is spent, password sign-in to that account answers `429` with `errorCode: "login_locked"` and `action: "reset_password"`, even for the right password, until the window passes. A browser that has signed in to the account before can still sign in, so the owner isn't locked out by someone else's guesses. Any new password ends the lockout at once, whether the owner changes it, resets it by email, or a team admin sets it. The owner is emailed when a lockout starts. An account with no email address is never locked, since it has no way to reset its password.
- **Wrong two-factor or recovery codes.** On an account with two-factor authentication, codes entered when signing in, over WebDAV, when confirming your identity before a sensitive change, when changing the email address, when turning two-factor off, and when testing the authenticator all count toward the same limit. Once it's spent, each of them answers `429` until the window passes, even for the right code. The one exception is a code that WebDAV accepted in the last 30 seconds, described under [WebDAV](#webdav). Codes entered while setting up two-factor authentication don't count.
- **Email confirmation codes.** A code older than an hour answers `400` with `code: "confirmation_code_expired"`; send a new one. Over the wrong-code limit, confirming answers `429` until the window passes, even for the right code. Sending a new code doesn't reset the count.

### Sites and workers

| Limit                               | Paid | Free | Anonymous |
| ----------------------------------- | ---- | ---- | --------- |
| Sites per account                   | 500  | 50   | 5         |
| Sites without a directory           | 50   | 5    | 1         |
| Subdomain reads per 10 s            | 200  | 200  | 100       |
| Subdomain `create` per minute       | 120  | 60   | 30        |
| Concurrent subdomain calls          | 20   | 10   | 5         |
| Worker metadata reads per minute    | 600  | 300  | 150       |
| Worker `create` (deploy) per minute | 120  | 80   | 40        |
| Worker `destroy` per minute         | 30   | 20   | 10        |
| Concurrent worker calls             | 10   | 5    | 3         |
| Concurrent deploys                  | 5    | 2    | 2         |

Over either site limit, [`puter.hosting.create()`](/Hosting/create/) fails with `subdomain_limit_reached`. Sites without a directory count toward both limits, including the ones whose directory was deleted. Workers don't count as sites. An account that's already over a limit keeps its sites and can still update them.

A worker's name may be up to 50 characters. A [`puter.workers.create()`](/Workers/create/) call with a longer name is rejected with `400 bad_request`.

### Apps

| Operation                                                                    | Paid      | Free      | Anonymous |
| ---------------------------------------------------------------------------- | --------- | --------- | --------- |
| `puter.apps.get()` / `puter.apps.list()`                                     | 100/10 s  | 100/10 s  | 50/10 s   |
| REST reads (`GET /apps`, `GET /apps/:names`, `POST /query/app`, record open) | 1,800/min | 1,800/min | 1,800/min |
| Writes (create, update, delete)                                              | 240/min   | 120/min   | 60/min    |

| Limit                                                              | Value                           | Scope       |
| ------------------------------------------------------------------ | ------------------------------- | ----------- |
| `nameAvailable`                                                    | 60/min                          |             |
| App icon                                                           | 12,000/min                      | Per network |
| App landing page (`/app/<name>`)                                   | 600/min                         | Per network |
| Names per batch app lookup (`GET /apps/:names`, `POST /query/app`) | 200, up to 200 characters each  |             |
| Buckets in one `puter.apps.get()` stats answer (`stats_grouping`)  | 10,000                          |             |
| `metadata`                                                         | 16 KiB, measured as JSON        |             |
| `filetypeAssociations`                                             | 200 entries, 60 characters each |             |

An app's `name` and `title` may be up to 100 characters and its `description` up to 7,000. A create or update over any of these is rejected with `400 bad_request`; nothing is truncated.

Resized copies of an app icon are made for images of up to 64,000,000 pixels. A larger one is still saved, and is served as it was uploaded.

### Profiles

| Limit                      | Value |
| -------------------------- | ----- |
| `getProfile` reads         | 120/min, per network |
| Profile writes             | 30/min |
| Profile picture (data URL) | 512 KiB |
| Display name               | 64 characters |
| Bio                        | 280 characters |

Another user's profile is readable only while that user is on a paid plan. Owners can always read and write their own.

### Email

[`puter.email.sendTransactional()`](/Email/sendTransactional/) requires a paid plan.

| Limit                                | Value |
| ------------------------------------ | ----- |
| Sends                                | 600/min |
| Concurrent sends                     | 20 |
| Recipients per send (to + cc + bcc)  | 10 |
| Attachments per send                 | 10, up to 25 MB in total |

### Sharing

These limits cover file sharing through [`puter.fs`](/FS/). KV shares are listed under [Key-value store](#key-value-store).

| Limit                                                           | Value | Scope |
| --------------------------------------------------------------- | ----- | ----- |
| [`fs.share()`](/FS/share/) / [`fs.unshare()`](/FS/unshare/) calls | 60/min, 500/day | |
| Reads ([`fs.getShares()`](/FS/getShares/), [`fs.listShared()`](/FS/listShared/), [`fs.listSharedByMe()`](/FS/listSharedByMe/)) | 600/min | |
| New shares                                                      | 200/day | Per user, all apps |
| Recipients per request                                          | 10 | |
| Items per request                                               | 50 | |

- All share-listing reads spend one budget, including `stat()` with `returnShares` (on top of its own `stat` budget).
- A new share gives someone access they didn't have. Changing the mode of an existing share, or re-sharing something the recipient already has, is free. Over the daily limit, `share` fails with `share_daily_limit_reached`.
- Sharing with **anyone with the link** ([`puter.fs.share()`](/FS/share/) with `{ anyone: true }`) requires a paid plan. A free account gets `subscription_required`, and the link stops working while the owner's plan has lapsed. Sharing with named people and teams is open to every account.

The notification and email that tell a recipient about a share have their own limits:

| Announcement                     | Limit                        |
| -------------------------------- | ---------------------------- |
| From one sender to one recipient | 1 per 15 minutes, 20 per day |
| To one recipient, from anyone    | 10 per hour, 50 per day      |

Over these, **the share still succeeds**; only the announcement is skipped. The recipient's notification still updates and groups senders ("alice and bob shared 5 items with you"). Emails triggered for one recipient within 5 seconds are sent as one digest.

Recipients can opt out of share email with the link in the email, and a deployment can turn it off with `share_email_notifications: false`. Recipients can also block shares from one sender or from everyone (**Settings → Security → Blocked people**); the sender's `share` then fails with `recipient_not_accepting_shares`.

### Notifications

An app, its workers and the tokens it issues can send `app.message` notifications to the user they act for, and to the other side of a [KV share](/KV/share/) made with `notify: true`. Each app has its own budget per recipient:

| Limit                             | Value                             | Scope             |
| --------------------------------- | --------------------------------- | ----------------- |
| `app.message` notifications       | 30/min, 1,000/day                 | Per user, per app |
| Pushes                            | 12/min, 1,000/day                 | Per user, per app |
| High-priority pushes              | 60/hour, then normal priority     | Per user, per app |
| Pushes from a new or unlisted app | 6/min, 200/day                    | Per user, per app |
| Notifications through a [KV share](/KV/share/) | 30/min, 500/day       | Per sender, recipient and app |
| Browsers with pushes turned on    | 5 per app with browser-prompt-only permission, 10 with Puter permission, 20 for Puter | Per user |
| Turning pushes on in a browser    | 10/min                            | Per user, per app |
| Turning pushes on across apps     | 30/min                            | Per user          |
| Turning pushes on from one IP     | 60/min                            | Per IP            |
| Confirmation pushes               | 5/hour                            | Per browser subscription |
| [Listing push devices](/Notifications/listDevices/) | 60/min              | Per user          |
| [Removing a push device](/Notifications/removeDevice/) | 30/min           | Per user          |
| [`markShown()`](/Notifications/markShown/) and [`dismiss()`](/Notifications/dismiss/) | 3,000 per 30 seconds each, 1,000 for a temporary account | Per user and app |
| Notifications on screen checked for dismissals | 50, with a 10-second timeout | Per page load or reconnect |
| `title`                           | 120 characters                    |                   |
| `text`                            | 240 characters                    |                   |
| `icon` (an `https` URL)           | 2,048 characters                  |                   |
| `target` (a path inside the app)  | 512 characters                    |                   |
| `data`                            | 1 KiB, measured as JSON           |                   |
| `group`                           | 128 characters                    |                   |
| `channel`                         | 32 characters                     |                   |
| `ttl`                             | 1 second to 1 day, default 1 hour |                   |

Characters are counted as Unicode code points, so most emoji count as one. A notification's `ttl` is how long a push service keeps trying to reach an offline device, not how long the notification is kept. A value over any size limit, or with a field the format doesn't have, fails with `400 bad_request`.

An [`onPush()`](/Notifications/onPush/) result keeps at most two buttons in `actions`, and each button's `action` and `title` can be at most 64 UTF-16 code units. Browsers may show fewer buttons.

A high-priority push also counts against the push limits. Past 60 an hour, and when Puter can't check that count, a push with `priority: 'high'` goes out at normal priority.

The notification limits count notifications written. A notification that replaces the app's earlier one with the same `group` counts against the per-minute limit only, not the per-day limit. [`notify()`](/Notifications/notify/#groups) says when a notification replaces one. Over a limit, the call fails with `429 too_many_requests`, and a refused call counts against neither window. A deployment can change these two limits with `notificationAppMessageLimits: { perMinute, perDay }`.

Notifications one side of a KV share sends the other through its handle count against the recipient's `app.message` limits, and also against the limit for that sender, recipient and app, across all their shares in that app. Over either one, the call fails with the same error, so the sender can't tell which limit it hit. A call that the recipient's limits refuse still counts against the share limit. The pushes count against the recipient's push limits and are billed to the recipient.

A notification goes out as a push only when no open page of the app is visible and focused when it arrives. The push limits count only pushes sent, and a replacement that goes out as a push counts like any other. An app gets the lower push limits while it's younger than 30 days or not approved for listing. A website using Puter.js starts out unlisted, so it gets the lower limits. Over a push limit, the call still succeeds and the notification still reaches the app live, but it isn't pushed.

A push carries about 4 KB, and one that doesn't fit has its text shortened. Turning pushes on in another browser past the app's browser limit removes that app's least recently seen one. A browser is also removed when its push service answers `404` or `410`, after 10 failed sends and over 3 days without receiving a push or renewing its registration, or after 60 days without either. A page that calls [`onPush()`](/Notifications/onPush/) renews it on load.

Push delivery is best effort. A push service's `429` or `5xx` answer gets at most one retry, and under heavy load a push can be skipped. A skipped or failed push isn't queued for later, and the notification stays available through [`puter.events.fetch()`](/Events/fetch/).

#### What pushes cost

A push an app sends with [`puter.notifications.notify()`](/Notifications/notify/) is billed to the user who receives it:

| What                        | Rate                       | Counted per                   |
| --------------------------- | -------------------------- | ----------------------------- |
| A push from an app          | 250 µ¢ ($2.50 per million) | Device that received the push |

A push to three of the user's devices counts three times. A push that didn't reach a device isn't charged. A user with no usage credit left gets no pushes from apps until they top up. Puter's own notifications, such as a share or a finished deploy, are free.

### Teams

| Limit                                      | Value |
| ------------------------------------------ | ----- |
| Team mutations                             | 60/min, 500/day |
| Team changes made by apps                  | 30/min, 300/day |
| Team reads                                 | 600/min |
| Teams one account may own                  | 1 |
| Seats per team, free owner                 | 3 |
| Seats per team, paid owner                 | Set by the owner's plan; 40 if the plan sets none |
| Member password resets                     | 20/day |
| Changes from an app that manages members   | 30/min, 300/day, on top of the mutation budget |
| Activity log downloads                     | 10/min, on top of the read budget |
| Activity log holds and releases            | 60/min |
| SIEM export tests                          | 10/min, on top of the mutation budget |
| SCIM requests                              | 500 per 10 seconds for each key |
| App config reads                           | 30/min |
| App config changes                         | 10/min, 100/day |
| Config one app keeps for a team            | 8 KB |
| Subteams per team                          | 500 |
| Subteams of one team an account can be in  | 100 |

The mutation and read budgets are per user, per app, not per team: administering several teams spends one budget. Subteam reads and changes spend them too. The app config budgets are per user across every team and app. Changes an app makes for a user, as described in [Manage members from an app](/Teams/appManagement/), also count against the budget for team changes made by apps, which is per user and shared by every app.

| App config call              | Cost                       | Charged to |
| ---------------------------- | -------------------------- | ---------- |
| A read                       | 50 µ¢ ($0.50 per million)  | The user reading |
| A save or a delete           | 250 µ¢ ($2.50 per million) | The user saving or deleting |

A read costs the same whether or not it's served from cache. A save that changes nothing is charged too. A refused call isn't charged.

- **Seats.** A seat is a Puter account the team creates and its owner pays for. Over the seat limit, provisioning fails with `seat_limit_reached`; over the team limit, creation fails with `team_limit_reached`. Both errors include the limit in `limit`.
- **Seat plan.** A seat on a team with no paid tier is on the `org_seat_free` plan, which gets **half** the free allowance and the free rate limits. A seat on a paid team tier gets that tier. A seat beyond the owner's current seat limit is on `org_seat_over_cap`, which has no allowance: only purchased credit can be spent.
- **Changing the seat limit.** The limit follows the owner's plan, so upgrading raises it immediately. Lowering it disables no one, but a team over the new limit can't add seats, and its newest seats beyond the limit lose their allowance until the team is back under or the owner upgrades. Seats count oldest first, a suspended seat included, and a change reaches seats within about a minute.
- **Seat limit.** The limit follows the owner's plan, unless the team has a fixed limit. The current limit is `seats.limit` in `GET /teams/:uid`.
- **Password resets.** A reset returns a temporary password once, valid for 24 hours. Until the member sets their own password, every request except signing in fails with `password_change_required`.
- **Required 2FA.** A team can require two-factor authentication for the accounts it created, its admins and its owner (not for other members who joined with their own accounts). Until one of them sets it up, every request except signing in and setting up 2FA fails with `two_factor_required`. The owner, and the admin turning this on, need 2FA first. The owner or an admin can clear a member's second factor if they lose their device; the reset is logged and the member is emailed.
- **Subteams.** Over the subteam limit, creating one fails with `subteam_limit_reached` and the limit in `fields.limit`. Adding an account that is already in 100 of the team's subteams is refused with the same code: a `409` on the single-account route, and a refused result with `limit` in a batch. While subteams are temporarily unavailable, calls fail with `503` `team_feature_unavailable` and `feature` set to `subteams`. See [Subteams](/Teams/administration/subteams/).
- **Deleting a team** frees the owner's team slot but not the seats. Its accounts are disabled, not removed, and keep their files and usernames.
- **Deleting a seat** requires disabling it first (`account_must_be_disabled_first` otherwise). Deletion is permanent, with no restore window: files, username and credentials are all removed. Disabled accounts are never deleted automatically.
- **Policies.** A team can turn features off and choose which apps its accounts can open. See [Policies](/Teams/administration/policies/).

### Events

See [Events](/Events/) for an overview, [Gaps](/Events/subjects/#gaps) for gap markers, and [Suspended subscriptions](/Events/onPersistent/#suspended-subscriptions) for suspension.

#### What an account can hold

<div class="info">KV sharing is in beta. Method shapes, limits, and behavior may change between releases.</div>

| Limit                                | Scope              | Paid | Free | Anonymous |
| ------------------------------------ | ------------------ | ---- | ---- | --------- |
| Persistent subscriptions             | Per user, all apps | 500  | 100  | 0         |
| Persistent subscriptions             | Per user, per app  | 100  | 25   | 0         |
| KV share handles                     | Per user, all apps | 25,000 | 5,000 | 0       |
| KV share handles                     | Per user, per app  | 10,000 | 2,000 | 0       |
| KV share handles with one other user | Per owner and holder | 256  | 256  | 0         |
| Session subscriptions                | Per connection     | 50   | 50   | 50        |
| Session subscriptions through one KV share handle | Per holder, all connections | 1,000 | 1,000 | 1,000 |

- A subscription over its limit fails with `events_subscription_limit`, and a share handle over its limit with `events_kv_handle_limit_reached`.
- Session subscriptions through a share handle also count toward the limit per connection. The limit through one handle counts the holder's subscriptions in one region, including ones on connections that dropped and haven't been cleaned up yet. The owner's own subscriptions through the handle don't count.
- Anonymous accounts get `events_durable_requires_account` for persistent subscriptions and `events_kv_handle_requires_account` for share handles.
- Unsubscribing or revoking frees a slot immediately. Revoked handles don't count. They stay in [`puter.kv.listSharedByMe()`](/KV/listSharedByMe/) for 30 days after they stop, and are then deleted.
- A persistent subscription [suspended](/Events/onPersistent/#suspended-subscriptions) with `permission_revoked` doesn't count toward the persistent subscription limits, since it never resumes. One suspended for any other reason still counts.
- A [`puter.kv.share()`](/KV/share/) call with several recipients is refused as a whole with `events_kv_handle_limit_reached` when its new shares would go over the all-apps or per-app limit. Sharing a prefix again with a user who already has it takes no slot. The limit per holder applies to each recipient on its own, and a recipient over it gets the error on their own item.
- A share handle minted without naming an app counts only toward the all-apps limit.
- A share's key prefix has a length limit that depends on the app's uid and the access level. For an app uid of the usual form, `app-` and a uuid, the prefix without its trailing `:` can be at most 168 characters for `watch`, 163 for `read`, and 162 for `write`. In the store that belongs to no app, it can be at most 199, 194, and 193. A longer prefix is refused with `invalid_kv_share_prefix`.
- The consent an app asks for with [`puter.perms.request('kvShare', …)`](/Perms/request/) names a prefix too. Its limit is 7 characters lower, so 161, 156, and 155 for an app uid of the usual form.
- When a share stops while a wider share of the same holder still covers its keys, calls through the stopped handle can keep working for up to 60 seconds. Without a wider share, access ends right away.
- A share's label may be at most 128 characters and 512 bytes (UTF-8), with at most 3 combining marks on one character. A longer label is refused with `kv_share_label_invalid`.

#### How many subscriptions one event reaches

Queue subscriptions skip the 250 ms coalescing window and keep each change separate.

Counted per event, per region:

| Limit                                  | KV, paid owner | KV, free or anonymous owner | Other events |
| -------------------------------------- | -------------- | --------------------------- | ------------ |
| Subscriptions that receive the event   | 2,048          | 128                         | 50           |
| Subscription filters checked           | 8,192          | 512                         | 200          |

- KV limits follow the plan of the **key's owner**, not the writer's or the subscribers'. If the owner's plan can't be looked up, the free numbers apply. A server with no metering uses the paid numbers.
- They count subscriptions, not people. A user with three tabs open counts three times.
- Subscriptions are counted with those of the owner of the key or file first, then the other users' subscriptions taking turns, one per user per round. Each change starts the turns at a random user. So one user with many subscriptions can't use up the limits for everyone else.
- Past the limit, the next subscriptions get a [gap marker](/Events/subjects/#gaps) instead of the event (up to the same number again), and any after that get nothing. With 300 subscriptions on a free owner's key, 128 get the event, 128 get a gap, and 44 get nothing.
- The region that handles the write delivers to every persistent subscription plus its own connected clients. Other regions deliver only to their own connected clients. So persistent subscriptions share one budget per event, while session subscriptions spread across regions can reach more in total.
- Values asked for with `includeValue` share a budget of **2 MB** per change, whatever the owner's plan. Each delivery that asked for the value spends the value's size as JSON, in the order above. A value of 1 KB or less reaches every subscription a paid owner's change can reach, and a 16 KB value reaches the first 128. Later deliveries carry the key without the value, and so does every delivery when the value is over **16 KB**.

#### Call budgets

| Call                                              | Limit    | Scope              |
| ------------------------------------------------- | -------- | ------------------ |
| `subscribe`                                       | 60/min   | Per user, all apps |
| `unsubscribe`                                     | 600/min  | Per user, all apps |
| Acknowledgements                                  | 600/min  | Per user, all apps |
| Share-handle mint / revoke                        | 60/min   | Per user, all apps |
| New recipients of `kv.share()`                    | 300/min, 2,000/hour | Per user, all apps |
| Recipients named in `kv.share()`                  | 1,200/min | Per user, all apps |
| `kv.share.received` notifications                 | 5/hour   | Per owner and holder |
| Handler publish / remove, app and user scope      | 60/min   | Per user, all apps |
| Subscription and share-handle listings (combined) | 120/min  | Per user, per app  |
| Handler listings                                  | 120/min  | Per user, per app  |
| Events worker listings                            | 120/min  | Per user, per app  |
| `fetch()`                                         | 120/min  | Per user, per app  |

Calls over any of these fail with `too_many_requests`. A share over the `kv.share.received` limit is still made, without notifying the holder. Listing pages hold up to 200 items, and a `fetch()` page defaults to 50 events and holds up to 200.

A [`puter.kv.share()`](/KV/share/) call names 1 to 50 recipients, and each one counts toward the named-recipient limit. A recipient who doesn't already have the share also counts toward the new-recipient limit, including a username that doesn't exist and a user the share is refused for. The call counts once toward the mint limit when it makes a share, changes one, or has any recipient who counts as new. A call where every recipient already has the share at the same access level and label counts only toward the named-recipient limit. When the recipients don't all fit in a limit, the whole call fails with `too_many_requests`, and the part that did fit still counts.

A client that runs a function `handler` for [`onPersistent()`](/Events/onPersistent/) tells the server which ones it runs when it connects and each time one is added or removed. Each of those counts as one acknowledgement. One refused with `too_many_requests` is sent again after 10 seconds.

Unsubscribing counts toward its own `unsubscribe` limit, not the `subscribe` one. Changing a subscription's context with [`puter.events.update()`](/Events/update/) counts toward the `subscribe` limit. Creating a [schedule](#schedules), or storing a notification with [`notify()`](/Notifications/notify/#send-it-later) and a `sendAt` more than 5 seconds ahead, counts toward the `subscribe` limit. Removing one counts toward `unsubscribe`, and listing or reading one toward the subscription listings.

#### Delivery

| Limit                                    | Value      | Scope                  |
| ---------------------------------------- | ---------- | ---------------------- |
| Deliveries without `queue`               | 3,000/min  | Per subscription       |
| `queue` deliveries                       | 120/min    | Per subscription       |
| Handler runs                             | 60/min     | Per user, per app      |
| Coalescing window                        | 250 ms     | Per subscription and subject |
| Time for a client to answer a `queue` delivery | 15 seconds | Per delivery     |
| Undelivered backlog                      | 10,000     | Per subscription       |
| Undelivered backlog                      | 1,000,000  | Per region             |
| KV value inlined in a delivery           | 16 KB      | Per delivery           |
| KV values inlined across deliveries      | 2 MB       | Per change, per region |

- Over a delivery rate, the event is replaced by a gap marker (`delivery_rate_limit`).
- Over the handler-run rate, a `queue` delivery waits and goes out later, and any other delivery runs only in connected clients. Neither counts as a handler failure.
- When a backlog is full, the oldest deliveries are dropped and replaced by one gap marker (`backlog_overflow`).

#### Handlers

| Limit                                  | Value                          | Scope              |
| -------------------------------------- | ------------------------------ | ------------------ |
| Published handlers                     | 100                            | Per app, all users |
| Source per handler                     | 64 KB                          | Per handler        |
| Source for all handlers combined       | 5 MB                           | Per app, all users |
| Handlers per `publishAll()` call       | 50                             | Per call           |
| Events worker deploys                  | 30/hour                        | Per app, all users |
| Published handlers in a user scope     | 20                             | Per user, per app  |
| Source for all handlers in a user scope combined | 1 MB                 | Per user, per app  |
| Events worker deploys for a user scope | 10/hour                        | Per user, per app  |
| Run timeout                            | 30 seconds                     | Per run            |
| Retry delay (`queue`, temporary errors) | 2 seconds, doubling, up to 5 minutes | Per delivery |
| Failures in a row before suspension    | 5                              | Per subscription   |
| `user` token lifetime in the events worker | 15 minutes                 | Per run            |

Failures count as in a row until the handler takes a delivery or an hour passes without another failure. Either one resets the count to zero.

Only the handler's own failures count, including a run past the 30-second timeout. A run in the events worker that Puter couldn't start or finish, or that threw after a Puter API call from `user` got a `5xx`, a `429`, or a network error, is retried on the same delay schedule and doesn't count. When Puter's answer names a longer wait (`Retry-After`), the retry waits that long, up to 5 minutes. Puter's own failures never suspend a subscription, and the events it holds while retrying stay within the backlog limits above.

Over the deploy limit, deliveries stay queued and retry after the hour rolls over.

A [user scope](/Events/handlers/#user-scope) holds the handlers one user published in one app, including every inline `handler` passed to [`onSchedule()`](/Events/onSchedule/) or [`onPersistent()`](/Events/onPersistent/). Each one is its own script. The scope-specific rows above are separate from the app's: they don't count toward the app's 100 handlers or 5 MB.

- A publish over the handler cap fails with `events_handler_limit`, and one over the combined source cap with `events_worker_too_large`. A single handler over 64 KB fails with `events_handler_too_large`.
- A user-scope handler that no subscription or schedule is bound to is removed once it's more than a day old.
- Publishing into a user scope needs credit on a hosted Puter server, and fails with `insufficient_funds` (402) without it. A server that hasn't turned user scopes on answers `events_user_handlers_disabled`. Listing and removing a scope's handlers need neither.

#### Worker units

| Limit                                    | Paid | Free | Scope              |
| ---------------------------------------- | ---- | ---- | ------------------ |
| Worker units held at once                | 100  | 16   | Per user, all apps |

The units are the user's [workers](/Workers/), their user scopes (one per app that holds a handler of theirs), and the [events workers](/Events/workers/) of apps they own. Only creating a new unit is refused, with a `403` and code `forbidden`. A user already over the limit keeps what they hold, and publishing into a scope they already have isn't refused.

#### Handler chains

| Limit                         | Scope                          | Paid | Free |
| ----------------------------- | ------------------------------ | ---- | ---- |
| Handler runs in one chain     | Per account holding the subscription | 12 | 4 |

- A write made through a handler's `user` in the events worker, or through a token `user` creates, is one run deeper than the event that ran the handler. Writes from anywhere else start a new chain. A handler can't start a chain outside this count through a worker of its own, since `user.workers.create` is refused.
- When an event reaches the limit, the events worker runs no handler for it. Without `queue`, it still reaches connected clients without running the persistent handler. A queued one is still offered to a connected client first and runs there. The dropped run leaves no gap marker and doesn't count as a handler failure.
- If the holder's plan can't be looked up, the free number applies. A server with no metering uses the paid number.

#### Suspended subscriptions

| Limit                              | Value |
| ---------------------------------- | ----- |
| Backlog kept                       | 100 deliveries |
| How long the backlog is kept       | 24 hours for `handler_not_found` and `failures`, 1 hour for `no_credit`. A `permission_revoked` backlog is dropped right away. |
| Suspended subscription deleted after | 30 days |
| Subscriptions suspended with `permission_revoked` kept | 500 per account. Past that, subscribing again deletes the oldest ones. |

When a kept backlog expires, it's replaced by one gap marker (`suspended_backlog_expired`).

#### Subjects and context

| Limit                                    | Value |
| ---------------------------------------- | ----- |
| Subject length                           | 4,096 characters |
| Match pattern                            | 256 characters, 16 segments, one `*` per segment, and one `**` in total. Through a KV share handle, the 256 characters are counted after the handle |
| KV key indexed on                        | The first 6 `:`-segments or 160 bytes, whichever is shorter. The rest is matched as a pattern |
| `context` on a persistent subscription   | 4 KB |

A pattern over its limits fails with `invalid_subject_pattern`, and a context over 4 KB with `events_context_too_large`.

#### Schedules

These limits apply to [`onSchedule()`](/Events/onSchedule/) schedules, and to notifications stored with [`notify()`](/Notifications/notify/#send-it-later) and `sendAt`. These are puter.com's limits.

| Limit                                                        | Scope              | Paid   | Free  | Anonymous |
| ------------------------------------------------------------ | ------------------ | ------ | ----- | --------- |
| Recurring schedules (`every` and `cron`)                     | Per user, per app  | 100    | 10    | 0         |
| Recurring schedules                                          | Per user, all apps | 1,000  | 50    | 0         |
| `at` schedules and stored notifications waiting to go out    | Per user, per app  | 1,000  | 100   | 0         |
| `at` schedules and stored notifications waiting to go out    | Per user, all apps | 5,000  | 300   | 0         |
| Runs per hour of all recurring schedules added up            | Per user, per app  | 1,800  | 40    | 0         |
| Runs per hour of all recurring schedules added up            | Per user, all apps | 18,000 | 120   | 0         |

A recurring schedule can run at most every 1 minute on a paid plan and every 15 minutes on a free one. For a `cron` schedule, that's the smallest gap between two of its runs.

- A create over a count fails with `events_schedule_limit`, one over the runs per hour with `events_schedule_budget`, and one under the minimum interval with `events_schedule_too_frequent`. Anonymous accounts get `events_durable_requires_account`.
- A recurring schedule's runs per hour are worked out when it's created. An `every` schedule counts 3,600 divided by its interval in seconds, rounded up to the next 0.001, so one that runs every minute counts 60, one that runs every 15 minutes counts 4, and one that runs every 7 minutes counts 8.572. A `cron` schedule counts the most runs it makes in any one hour, over its next 10,000 runs or 400 days. So a paid plan fits 30 schedules that run every minute in one app, and a free plan fits 10 that run every 15 minutes.
- One-time `at` schedules and stored notifications count only toward the waiting limits, until they run or are cancelled.
- A suspended schedule still counts. A schedule stops counting as soon as it's removed or its last run finishes.
- Schedules don't count toward the persistent subscription limits.
- These limits are checked when a schedule is created or its timing is replaced with [`updateSchedule()`](/Events/updateSchedule/), against the user's current plan. An update excludes its own schedule from the count and budget. Schedules made before a change to a plan with lower limits keep running. New schedules and timing changes are held to the current plan.

| Limit                                              | Value                                   | Scope              |
| -------------------------------------------------- | --------------------------------------- | ------------------ |
| Schedule runs                                      | 200 per minute                          | Per user, per app  |
| Schedule runs at once                              | 8 per server                            | Per user, all apps |
| Time from a run's slot until it starts             | Usually within 60 seconds               | Per run            |
| Spread after the slot, recurring                   | Under 30 seconds, or under a tenth of the smallest gap if that's less | Per schedule |
| Spread after the slot, `at` and stored notifications | Under 10 seconds                      | Per schedule       |
| Run timeout                                        | 30 seconds                              | Per run            |
| Retry delay                                        | 2 seconds, doubling, up to 5 minutes    | Per run            |
| Failures in a row before suspension                | 5                                       | Per schedule       |
| Wait while the user's account is suspended         | 15 minutes, then tried again            | Per run            |
| `missed` count                                     | Up to 1,000                             | Per run            |
| `maxRuns`                                          | 1 to 100,000                            | Per schedule       |
| `every`, and how far ahead `at`, `startAt`, the first run and `sendAt` can be | 366 days     | Per schedule       |
| Cron expression                                    | 128 characters                          | Per schedule       |
| Runs checked when a `cron` schedule is created     | 10,000 runs or 400 days, whichever ends first | Per schedule |
| `cron` schedules checked at once                   | 2, with 8 more waiting                  | Per server         |
| Tries when other changes race an [`updateSchedule()`](/Events/updateSchedule/) | 5, then `events_failed` | Per call |
| Pause after an interrupted [`updateSchedule()`](/Events/updateSchedule/) | At least 60 seconds | Per schedule |
| `context`                                          | 4 KB                                    | Per schedule       |
| Events worker deploys started by schedule runs     | 8 at once                               | Per region         |
| Ended schedules kept in `listSchedules()`          | 7 days                                  | Per schedule       |
| A stored notification sent within 5 seconds        | Sent right away instead                 | Per notification   |
| Attempts to send a stored notification             | 5, excluding rate-limited sends, then it's dropped | Per notification   |
| A stored notification over its recipient's limits  | Dropped 6 hours after `sendAt`          | Per notification   |
| A stored notification, as JSON                     | 16 KB                                   | Per notification   |

- Over the schedule runs per minute, runs wait for the next minute. They don't fail and don't count as failures. This limit is separate from the 60 handler runs a minute for subscriptions, so neither one uses up the other.
- Over the runs at once, a run waits about 3 seconds and tries again. It doesn't fail, doesn't count as a failure, and keeps its `event.id` and `missed` count.
- A run that finds 8 deploys already started waits 5 seconds and tries again.
- A stored notification over its recipient's [notification limits](#notifications) waits at least a minute and tries again, without using one of its 5 attempts.
- A `cron` create that finds 2 checks running and 8 waiting fails with `events_schedule_busy`. Try again in a moment.
- A run that Puter couldn't get to its handler is retried until the schedule's next run is due, and then it's dropped. An `at` schedule's run, or a schedule's last run, is retried for 24 hours. A dropped run isn't billed and doesn't count as a failure.
- A stored notification counts toward the [notification limits](#notifications) of its recipient when it goes out, not when it's stored.

| Call                                                | Limit                                | Scope              |
| --------------------------------------------------- | ------------------------------------ | ------------------ |
| `onSchedule()`, [`updateSchedule()`](/Events/updateSchedule/), and `notify()` with a later `sendAt` | 60/min, shared with `subscribe`     | Per user, all apps |
| `removeSchedule()` and `notifications.cancel()`     | 600/min, shared with `unsubscribe`   | Per user, all apps |
| `listSchedules()` and `getSchedule()`               | 120/min, shared with the subscription listings | Per user, per app |

A [`listSchedules()`](/Events/listSchedules/) page holds 50 schedules by default, and up to 200. Calls over any of these limits fail with `too_many_requests`. A create refused for its options, its handler or a missing permission still counts toward the [`onSchedule()`](/Events/onSchedule/) limit, and removing a schedule that doesn't exist still counts toward the [`removeSchedule()`](/Events/removeSchedule/) limit.

#### What events cost

Deliveries are billed to the account holding the subscription:

| Line                        | Rate                       | Counted per     |
| --------------------------- | -------------------------- | --------------- |
| `events:delivery:broadcast` | 10 µ¢ ($0.10 per million)  | Delivered event |
| `events:delivery:single`    | 100 µ¢ ($1 per million)    | Delivered event |

µ¢ is a microcent (a millionth of a cent). Deliveries for `queue` subscriptions bill on the `single` line, and every other delivery, session subscriptions included, bills at the broadcast rate. Handler runs bill separately as worker usage.

Each [schedule](/Events/onSchedule/) run bills once on the `single` line, to the user holding the schedule, however many attempts it takes. That includes a run whose handler threw. A schedule that runs every minute costs about $0.04 a month on top of its handler's worker usage. A [stored notification](/Notifications/notify/#send-it-later) bills nothing until it goes out, and then only its push, as [What pushes cost](#what-pushes-cost) describes.

Nothing is billed for idle subscriptions and schedules, skipped schedule runs (counted in `missed`), schedule runs stopped by the handler chain limit, events a filter excluded, writes merged by coalescing, deliveries stopped by a permission check, deliveries with no client connected to receive them and no handler run, `queue` deliveries still waiting to reach a client or a handler, retries (a `queue` event bills once however many attempts it takes), and gap markers.

When the holder's balance runs out, deliveries stop and persistent subscriptions and schedules are suspended with `no_credit`, and the holder is notified. The backlog is kept for 1 hour. Topping up resumes them within a few minutes.

### Networking

[`puter.net`](/Networking/) sockets connect through a relay that takes a token. Each token is valid for 24 hours, or until the session that created it ends. A page fetches one token when it opens its first socket and reuses the connection for later sockets; `puter.net.generateWispV1URL()` fetches a new one on every call.

| Limit                     | Paid | Free | Anonymous |
| ------------------------- | ---- | ---- | --------- |
| Relay tokens per minute   | 60   | 30   | 10        |

The relay checks a token with Puter each time it opens a connection, at most **300 checks/min** per account. Every token an account creates counts toward that one limit. A connection over the limit is refused the same way as one with an invalid token.

Traffic through the relay costs $0.25 per GiB in each direction and is billed to the user the token belongs to. When that user's balance runs out, the relay closes their sockets within about a minute and refuses new ones. After a top-up, new sockets connect again within about a minute.

The relay also closes sockets that are still sending or receiving data after the account is suspended or deleted. It closes them within about a minute. When the session that created a token ends, the token can't open a new connection to the relay. A connection that's already open keeps working, and the page can keep opening sockets on it.

### Peer connections

| Limit                          | Paid | Free | Anonymous |
| ------------------------------ | ---- | ---- | --------- |
| Relay credentials per minute   | 30   | 10   | 5         |
| Guest grants issued per minute | 30   | 10   | 5         |

| Limit | Value | Scope |
| ----- | ----- | ----- |
| Signalling details reads | 3,000/min | Per network |
| Relay credentials for guests | 60/min | Shared by all guests of one host account |

Relay traffic a guest sends is billed to the account that issued the grant. Issue a grant for the session you mean to host and let it expire rather than reusing it.

A request for relay credentials, from a host or a guest, fails with `504 upstream_timeout` if the relay provider doesn't answer within 10 seconds.

### Live connections

| Limit                                  | Paid | Free | Anonymous |
| -------------------------------------- | ---- | ---- | --------- |
| Open realtime connections per account  | 400  | 200  | 100       |

An account can also hold at most **150** open connections from one origin, so a single page can't use up the whole allowance. Over either limit, the new connection is closed as soon as it opens; connections already open stay up.

### All driver calls

Every driver call also counts toward **8,000 calls/min**, before the per-API limits above. It only exists to catch runaway loops; a client that hits it is looping. A [worker](#workers) gets this number for each visitor.

JSON replies validated by the Mistral, OpenAI image and transcription, BytePlus image, Together image and video, and xAI image clients are capped at 64 MiB. Larger replies fail with `502 upstream_failed`.

Non-streaming [`puter.ai.chat()`](/AI/chat/) replies from most providers are capped at 64 MiB. A larger reply fails with `400 upstream_provider_unavailable` when no other provider can answer the request.


## Storage quota

Every account has a filesystem quota (200 MiB free; paid plans add more). It counts bytes stored, not bytes transferred, and deleting files frees space immediately. At the limit, writes fail with `413 input_too_large`; reads keep working. `puter.fs.space()` returns `{ capacity, used }`.

An upload reserves its declared size, minus the size of any file it replaces, from the moment it starts. Where the replaced file is kept as an [earlier version](#earlier-versions), only the size of a version that's deleted for it is subtracted. The reservation is released when the upload completes (the real size counts instead), is cancelled, or expires (15 minutes after starting by default, at most 1 hour, plus 5 minutes' grace). An abandoned upload holds its space until it expires. A `startBatchWrite` that doesn't fit fails as a whole, up front. `space()` counts stored bytes only, not reservations.

### Earlier versions

Each account decides how many [earlier versions](/FS/listVersions/) of its files are kept, under Version history on the Account page of the Puter dashboard. The setting covers every file the account owns, whoever writes to it.

| Plan | Kept by default | At most |
| ---- | --------------- | ------- |
| Free | None | 2 per file |
| Paid | 2 per file | 1,000 per file |

The setting can be read and changed 60 / 30 / 15 times a minute.

An overwrite that takes a file over the number deletes its oldest version for good. The new content then only needs room for what it adds to the total. With version history off, an overwrite deletes the content it replaces. When an account lowers the number, older versions of all its files are deleted for good.

When an account moves to a plan that keeps fewer, the versions it has are kept for another 30 days. Then the ones that the new plan doesn't cover are deleted.

## Request timeouts

Puter.js stops a request that makes no progress for too long and rejects it with `code: "request_timeout"`. The clock restarts whenever the request moves: a state change, response bytes arriving, or upload progress where the runtime reports it. A download or stream that keeps moving is never cut off, however long it takes. The file contents `puter.fs.upload()` and `puter.fs.write()` send are not subject to this limit.

| Request                                                                                                           | Stopped after this long without progress |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Reads: read-only calls such as `puter.kv.get()`, `puter.kv.list()`, `puter.apps.get()` and `puter.hosting.list()` | 60 s                                     |
| Everything else, including writes, AI calls, streamed responses and every `puter.fs` call                         | 15 min                                   |

A read is held to 60 s only while progress can be seen: before the response headers arrive, and after them once the body has started arriving. Node.js, service workers and Puter Workers report no progress for a non-streamed body, so there a read moves to the 15 min limit once its headers are in.

A read that times out is retried once. A write or AI call that times out is never retried, because the server may already have done the work: check before repeating it. A stream that stalls throws `{ message, code: "request_timeout" }` from its loop.

## What happens when you hit a limit

| Status | `code`                  | Meaning                               | What to do |
| ------ | ----------------------- | ------------------------------------- | ---------- |
| `429`  | `too_many_requests`     | Rate or concurrency limit             | Back off and retry. Windows are at most 60 s, or 1 h for sustained filesystem mutations; [sign-in](#sign-in) limits run up to a day. The uploads-in-progress limit clears only when uploads finish, are cancelled, or expire. |
| `402`  | `insufficient_funds`    | Monthly credit spent, and for key-value and filesystem calls the [reserve](#usage-credit) too | The user buys credit or upgrades; the allowance resets next month. |
| `402`  | `subscription_required` | The endpoint requires a paid plan     | The user upgrades. Retrying or waiting doesn't help. |
| `413`  | `storage_limit_reached` | Storage quota reached                 | The user deletes files or upgrades. |
| none   | `request_timeout`       | No progress within the [request timeout](#request-timeouts) | Retry if the call is safe to repeat. A write or AI call may already have run. |

Errors are JSON: `{ "error": …, "message": …, "code": … }`.

A key-value or filesystem call that runs on the [reserve](#usage-credit) succeeds, and its response has the header `X-Puter-Usage: exhausted`.

### What Puter.js already does for you

For `insufficient_funds`, `subscription_required` and `storage_limit_reached`, the SDK shows the user an upgrade dialog automatically: through `puter.ui.requestUpgrade()` in an app, or a dialog the SDK renders on the web. The dialog names the refused call and, for a plan gate, what needs the plan (the SDK's own wording where it has one, otherwise the server's `message`).

The promise still rejects with the error above. An app that writes files should handle `storage_limit_reached` so a save doesn't fail silently, and anything running in a loop should back off on `429`.

When a key-value or filesystem call runs on the [reserve](#usage-credit), the SDK tells the user their account is out of usage the same way, at most once every 5 minutes in each browser tab. The call still resolves with its normal result. In Node.js and workers the SDK shows nothing.

## Checking usage from your app

- `puter.fs.space()` → `{ capacity, used }` in bytes, live.
- `puter.auth.getMonthlyUsage()` → month-to-date spend and remaining allowance, per API.

Total spend and remaining allowance are always current. The per-API and per-app breakdowns can lag by up to about a minute. Past 5,000 distinct APIs in a month, the rest are grouped under `other`.
