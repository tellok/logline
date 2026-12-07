# Asynchronous reporting

[简体中文](./reporting.zh-CN.md)

Use a reporting plugin when a destination needs a **live, best-effort** copy of ordinary logline calls. Each instance owns its own in-memory queue, retry budget and transport. Importing `logline` does not start a reporter or attach listeners. The plugin needs neither IndexedDB nor Vite.

## Example: a custom HTTP transport

This example uses an application gateway with an intentionally simple contract: **204 means every submitted ID was durably accepted**. It is not the response contract of the Logline ingestion API, which returns per-ID acknowledgements. Authenticate callers at the gateway; keep backend credentials there, not in a browser bundle.

```ts
import { configureLogline } from 'logline';
import { createReportingLoggingPlugin, type ReportingTransport } from 'logline/plugin/reporting';

const gateway: ReportingTransport = {
  name: 'application-gateway',
  async send(events, { signal }) {
    const ids = events.map((event) => event.id);
    const response = await fetch('/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(events),
      signal,
    });
    const accepted = response.status === 204;
    const retry = !accepted && (response.status === 408 || response.status === 429 || response.status >= 500);
    const delay = response.headers.get('Retry-After'); // This gateway uses delay-seconds.
    return {
      acceptedEventIds: accepted ? ids : [],
      retryableEventIds: retry ? ids : [],
      rejectedEventIds: !accepted && !retry ? ids : [],
      retryAfterMs: retry && delay && /^\d+$/.test(delay) ? Number(delay) * 1000 : undefined,
    };
  },
};
const reporting = createReportingLoggingPlugin({
  transport: gateway,
  sampleRate: 0.1,
  levelSampleRates: { ERROR: 1 },
  context: { release: 'demo', environment: 'staging' },
});
configureLogline({ plugins: [reporting] }); // Include any other explicit plugins here.
```

For **Sentry**, map levels, message and sanitized fields to SDK events. Assign IDs or deduplication metadata and acknowledge only what the adapter can actually guarantee: an SDK enqueue is not necessarily remote acceptance. Disable overlapping SDK retries, console breadcrumbs or automatic global-error capture as appropriate. For **ELK**, send to an authenticated ingestion service, map `timestamp` to `@timestamp`, and use the delivery ID for idempotency. If bulk indexing partially fails, classify individual items (e.g. mapping rejection vs. temporary overload); never acknowledge a whole batch solely because its HTTP status was 200.

## Options and limits (per instance)

| Option                                        |            Default | Meaning                                                                                                                                                    |
| --------------------------------------------- | -----------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transport`                                   |           required | Named transport; one attempt per `send(batch, { signal })` call.                                                                                           |
| `storage`                                     |               none | Optional `ReportingStorage` outbox (e.g. `createIndexedDBReportingStorage()` or a disk store) to retry unacknowledged events across reloads/restarts.      |
| `filter`, `sampleRate`, `levelSampleRates`    |    none, `1`, `{}` | Apply the synchronous predicate, then a level override or the global rate. `0` drops all; `1` keeps all before capacity checks. Decide once, not on retry. |
| `context`, `snapshotKeys`, `transform`        |               none | Explicit application context, extra data-property names to snapshot, and a synchronous redaction hook.                                                     |
| `maxQueueEvents`, `maxQueueBytes`             |       1,000; 1 MiB | Total admitted events and summed UTF-8 event JSON bytes, **including** in-flight events and retry backlog.                                                 |
| `overflowPolicy`                              |      `drop-newest` | Choose `drop-oldest` to evict queued events in admission order until the incoming event fits. In-flight events are protected.                              |
| `rateLimitPerSecond`                          |          unlimited | A destination-local token bucket admits an initial burst of this many events, then refills continuously at that rate. Retries use no tokens.               |
| `dedupeWindowMs`, `maxDedupeEntries`          |       0 (off), 256 | Suppress repeated sanitized content for this long after admission. At capacity, forget the oldest fingerprint.                                             |
| `flushOnExit`                                 |             `true` | Attempt delivery on page hide or Node’s natural exit.                                                                                                      |
| `maxBatchEvents`, `maxBatchBytes`             |         50; 64 KiB | Maximum count and encoded JSON array bytes (including brackets and commas); account separately for any transport envelope.                                 |
| `flushIntervalMs`, `maxConcurrentBatches`     |           1,000; 1 | Maximum coalescing delay for an eligible small batch; maximum active requests. Capacity, pause and cooldown still apply.                                   |
| `requestTimeoutMs`, `maxAttempts`, `maxAgeMs` | 10,000; 5; 300,000 | Abort overdue requests; attempts include the first send. Age is measured from local intake, not the supplied log timestamp.                                |
| `retryBaseMs`, `retryMaxMs`                   |        500; 30,000 | Exponential retry cap, doubled each attempt up to the maximum. Each delay is randomized between half its cap and its cap.                                  |
| `onStatus`                                    |               none | Coalesced metrics callback outside `onLog`; callback failures do not propagate.                                                                            |

Integer limits range from 1 to 2,147,483,647, with zero also allowed for `dedupeWindowMs`. Sampling rates must be finite and between 0 and 1. The plugin rejects invalid options at construction. Sampling, admission limits and deduplication apply independently to each destination. Deduplication compares level, message, fields, tags and context after sanitization and transformation. It ignores delivery IDs, generated timing fields and object property order. Only admission starts the deduplication window. If an event exceeds the batch limit or cannot fit alongside in-flight events, the incoming event is dropped under either overflow policy.

`getMetrics()` exposes `queued`, `inFlight`, held `bytes`, and cumulative `accepted`, `retried` (repeat attempts started), `rejected`, `expired`, `discarded`, `sampledOut`, `rateLimited`, `deduplicated`, `overflow`, `failed`, and `lastFailure`. Each capacity drop increments `overflow`. Evicting a queued event counts as `discarded` in an outstanding flush result. Internal failures never log to console. Keep adapters and hooks free of logging to avoid feedback loops.

## Snapshot and privacy

Each `ReportingEvent` has a stable string `id`, `level` (`TRACE`, `DEBUG`, `LOG`, `WARN`, `ERROR`), `timestamp` (original epoch milliseconds), `message` (formatted text including source prefixes), and optional JSON `fields`, `context` and `tags`. Fields preserve timestamp components and sanitized argument details; IDs, not timestamps or arrival order, identify events. Provide release/environment/session/trace metadata explicitly. The reporter does not send the raw record or retain references to mutable arguments.

Tags mirror the record's own flat string pairs (from `configureLogline({ tags })` and per-call input objects), re-sanitized at intake: keys outside `^[A-Za-z_][A-Za-z0-9_-]{0,63}$`, accessors, and empty or non-string values are dropped; values are capped at 256 code units; at most 16 entries survive. A transform may replace `event.tags`; its output passes through the same cleaning.

Sampling and a **bounded per-event snapshot run synchronously** before the logger returns. Batch encoding/network I/O occur later, so logging never awaits delivery. Only known data properties and those explicitly listed in `snapshotKeys` are inspected; unknown object properties are omitted rather than enumerating arbitrary objects. Use `snapshotKeys` for application-specific metadata. The built-in schema covers error details (`name`, `message`, `stack`, `cause`, `code`), common structured data (`status`, `id`, `type`, `value`, `data`, `details`, `error`, `nested`, `user`, `durationMs`, `count`), application identifiers (`environment`, `release`, `traceId`, `sessionId`, `userId`), known masked fields and the snapshot's own fields. Up to 24 extra keys may be provided (1–64 ASCII word characters, dots or hyphens; prototype and serializer keys are excluded). Per pass, the snapshot visits up to 96 values, to depth 4, with at most 16 elements per array. Strings are capped at 2,048 UTF-16 code units each, 8,192 in total; standard context identifiers are limited to 256. A final event above 64 KiB is discarded even if the transport allows larger batches. Cycles, unsupported values, accessors, Error data and oversized values are handled conservatively; missing details cannot be reconstructed. Existing masking rules are not a universal secret detector: avoid logging secrets and use `transform` to redact application-specific values (return `undefined` to discard). Transform receives a detached snapshot, and its output is sanitized again; it cannot change delivery identity or chronology. Keep hooks fast. Hook/snapshot failures affect at most that event.

## Acknowledgements and lifecycle

While a retry outbox is loading, a flush includes restored entries and live entries outstanding when it was called. A timeout or a zero-timeout poll can report `timedOut: true` with `remaining: 0` while the stored count is still unknown.

- Return **all three ID arrays**, forming an exact disjoint partition of the submitted IDs. A duplicate, unknown or missing ID or invalid `retryAfterMs` invalidates the entire result. Hints larger than `maxRetryAfterMs` (default 300,000 ms) are malformed: they never install a cooldown or delay unrelated batches. Increase this limit for a destination that legitimately requests longer pauses. Malformed results, transport throws/rejections and timeouts retry the batch within finite limits. Accepted and permanently rejected items are removed immediately; only retryable items remain. No reporting acknowledgement clears diagnostic IndexedDB data.
- Batches start after intake at count, byte, waiting-time or flush thresholds. Due retries alternate with fresh work. Backoff is per event; an optional nonnegative finite `retryAfterMs` establishes a minimum wait for **all new requests to this destination**, not requests already in flight. Events never occupy two active local requests. Receivers may see duplicates after timeouts or lost acknowledgements: honor abort signals, deduplicate on `id`, and reconstruct chronology from timestamps. There is no exactly-once or guaranteed-delivery promise.
- `await reporting.flush({ timeout: 5000 })` drives the ordinary scheduler for entries outstanding at call time. The default timeout is 30 s. Later logs may share requests but do not extend the cutoff. The result contains `accepted`, `rejected`, `expired`, `discarded`, `remaining`, `timedOut` for that cutoff. Timeout does not cancel delivery, bypass backoff, or override pause. A zero timeout polls without waiting. `maxFlushWaiters` (default 16) bounds simultaneous waiting calls per instance: at capacity, an additional waiting call immediately rejects with `RangeError` without starting a timer or disturbing existing flushes. Polls and empty queues never consume slots. A slot is freed on completion, timeout or disposal.
- `pause()` suspends new requests; current requests finish and intake/expiry continue. `resume()` re-enables sending. `dispose()` permanently stops intake, clears timers, aborts requests and discards outstanding events, including those in active requests. Call `flush` first for a bounded delivery attempt before shutdown; call `dispose` immediately instead to revoke consent. It cannot retract events already sent.
- With `flushOnExit` enabled, a nonempty queue listens for browser `pagehide` and hidden `visibilitychange`, or Node `beforeExit`. The handler starts eligible batches before returning, with the usual concurrency, pause and cooldown limits. Lifecycle requests carry `context.keepalive`. The server transport uses fetch keepalive for envelopes up to 64 KiB. Browsers also limit outstanding keepalive bytes across requests. For an orderly shutdown, await `flush({ timeout })`; abrupt termination, including `process.exit()`, can lose buffered events.
- Installation is idempotent. Reuse the same instance across configuration changes. Removing an instance stops new dispatch while its queue continues under its own lifecycle controls. Dispose removed instances to release resources. An empty queue removes its lifecycle listeners. By default the queue lives purely in memory; pass `storage` (such as `createIndexedDBReportingStorage({ databaseName, maxEntries })` in browsers or a file-backed `ReportingStorage` in Node) to persist unacknowledged entries for retry across reloads without blocking `onLog`. Calling `dispose()` also clears any configured outbox. There is no replay of historical diagnostic logs.

**Capture boundary:** reporting receives ordinary logline plugin dispatch only. It does not consume HTML Interop's startup cache, attach global `error` / `unhandledrejection` listeners, or capture ordinary console calls after takeover. Startup and global-error records written directly by the IndexedDB plugin remain diagnostic-only; use an explicit integration for other capture sources.
