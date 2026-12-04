import {
  createReportingLoggingPlugin,
  type ReportingOptions,
  type ReportingTransport,
  type ReportingSendResult,
} from 'logline/plugin/reporting';

/** Address and credentials for exactly one destination. No hosted service is assumed. */
export interface LoglineServerOptions {
  /** Project ingestion DSN: https://<project-key>@host[/prefix]/<project-uuid>. */
  readonly dsn: string;
  /** Optional fetch-compatible client, for example in a non-browser runtime. */
  readonly fetch?: typeof fetch;
  /** Optional payload compression. When set to `'gzip'`, compresses eligible request bodies with `Content-Encoding: gzip`. */
  readonly compression?: 'none' | 'gzip';
}

/** Parse the raw DSN before URL normalization; never include credentials or parser diagnostics in errors. */
function destination(dsn: string) {
  const invalid = () => new TypeError('Expected a project ingestion DSN (HTTPS, or HTTP on loopback)');
  if (typeof dsn !== 'string' || /[\s\\?#]/.test(dsn) || !/^https?:\/\/llpk_[A-Za-z0-9_-]{43}@[^/@]+\//i.test(dsn))
    throw invalid();
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    throw invalid();
  }
  const key = url.username;
  const projectId = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
  const loopback =
    ['localhost', '[::1]'].includes(url.hostname) ||
    (/^127\./.test(url.hostname) && /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname));
  if (
    !/^llpk_[A-Za-z0-9_-]{43}$/.test(key) ||
    url.password ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(projectId)
  )
    throw invalid();
  url.username = '';
  url.pathname = url.pathname.slice(0, -projectId.length) + 'api/v1/logs';
  // Refuse a misconfigured DSN that repeats the credential in the hostname or proxy prefix.
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.href);
  } catch {
    throw invalid();
  }
  if (decoded.toLowerCase().includes(key.toLowerCase())) throw invalid();
  return { endpoint: url.href, projectId, key };
}

function retryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

const ids = (value: unknown): value is string[] => Array.isArray(value) && value.every((id) => typeof id === 'string');
const record = (input: unknown): input is Record<string, unknown> => typeof input === 'object' && input !== null;

/** Bound the decoded response even if a proxy strips Content-Length or returns an error page. */
async function acknowledgement(response: Response): Promise<ReportingSendResult> {
  if (!response.body) throw new Error('Missing ingestion acknowledgement');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 1024 * 1024) {
        await reader.cancel();
        throw new Error('Ingestion acknowledgement exceeds 1 MiB');
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  const result: unknown = JSON.parse(text + decoder.decode());
  if (
    !record(result) ||
    !ids(result.acceptedEventIds) ||
    !ids(result.retryableEventIds) ||
    !ids(result.rejectedEventIds) ||
    (result.retryAfterMs !== undefined &&
      (typeof result.retryAfterMs !== 'number' || !Number.isFinite(result.retryAfterMs) || result.retryAfterMs < 0))
  )
    throw new Error('Invalid ingestion acknowledgement');
  return {
    acceptedEventIds: result.acceptedEventIds,
    retryableEventIds: result.retryableEventIds,
    rejectedEventIds: result.rejectedEventIds,
    retryAfterMs: result.retryAfterMs,
  };
}

async function compressGzip(json: string, rawBytes: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (typeof CompressionStream !== 'function' || rawBytes < 256) return undefined;
  const stream = new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'));
  const buffer = await new Response(stream).arrayBuffer();
  const compressed = new Uint8Array(buffer);
  return compressed.byteLength < rawBytes ? compressed : undefined;
}

/** Create a one-attempt HTTP transport. The reporting plugin owns all buffering, retries and timeouts. */
export function createLoglineServerTransport(options: LoglineServerOptions): ReportingTransport {
  const { endpoint, projectId, key } = destination(options.dsn);
  const request = options.fetch ?? globalThis.fetch;
  if (typeof request !== 'function') throw new TypeError('Expected a fetch implementation');
  const compression = options.compression ?? 'none';
  if (compression !== 'none' && compression !== 'gzip') throw new TypeError('Invalid compression option');
  return {
    name: 'logline-server',
    async send(batch, { signal, keepalive }) {
      signal.throwIfAborted();
      let response: Response;
      try {
        const json = JSON.stringify({ projectId, events: batch });
        const rawBytes = new TextEncoder().encode(json).byteLength;
        const gzipped = compression === 'gzip' ? await compressGzip(json, rawBytes) : undefined;
        signal.throwIfAborted();
        const wireBytes = gzipped ? gzipped.byteLength : rawBytes;
        const headers: Record<string, string> = gzipped
          ? { 'content-type': 'application/json', 'content-encoding': 'gzip', authorization: `Bearer ${key}` }
          : { 'content-type': 'application/json', authorization: `Bearer ${key}` };
        response = await request(endpoint, {
          method: 'POST',
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
          signal,
          headers,
          body: gzipped ?? json,
          // The Fetch keepalive limit applies to the complete encoded envelope.
          keepalive: Boolean(keepalive && wireBytes <= 65_536),
        });
      } catch (error) {
        // A custom fetch implementation may include its request headers in the error.
        signal.throwIfAborted();
        if (error instanceof DOMException && error.name === 'AbortError') throw error;
        throw new Error('Ingestion request failed');
      }
      const delay = retryAfter(response.headers.get('Retry-After'));
      // Quota and intake capacity can defer new IDs while acknowledging IDs already received durably.
      if (response.ok || response.status === 429 || response.status === 503) {
        try {
          const result = await acknowledgement(response);
          return { ...result, retryAfterMs: Math.max(delay ?? 0, result.retryAfterMs ?? 0) };
        } catch {
          signal.throwIfAborted();
          if (response.ok) throw new Error('Invalid ingestion acknowledgement');
          // A generic gateway can return an HTML or empty retryable response.
        }
      } else {
        // Ignore cleanup failures; a stream cancellation error can contain the upstream response body.
        await response.body?.cancel().catch(() => undefined);
      }
      const transient = response.status >= 500 || [408, 425, 429].includes(response.status);
      const eventIds = batch.map((event) => event.id);
      return {
        acceptedEventIds: [],
        retryableEventIds: transient ? eventIds : [],
        rejectedEventIds: transient ? [] : eventIds,
        retryAfterMs: delay,
      };
    },
  };
}

/** Installable, independently managed destination; no request is made by construction or import. */
export function createLoglineServerReporter({
  reporting,
  ...destination
}: LoglineServerOptions & { readonly reporting?: Omit<ReportingOptions, 'transport'> }): ReturnType<
  typeof createReportingLoggingPlugin
> {
  return createReportingLoggingPlugin({ ...reporting, transport: createLoglineServerTransport(destination) });
}
