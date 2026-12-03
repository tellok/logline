import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createLoglineServerReporter, createLoglineServerTransport } from 'logline-server-reporter';

const key = `llpk_${'a'.repeat(40)}A-_`;
const projectId = '00000000-0000-4000-8000-000000000001';
const dsn = `https://${key}@logs.example.test/proxy/${projectId}`;
const options = { dsn };
const batch = [
  { id: 'a', level: 'WARN', timestamp: 1700000000000, message: 'Synthetic example' },
  { id: 'b', level: 'LOG', timestamp: 1700000000001, message: 'Another example' },
];
const ctx = { signal: new AbortController().signal };
const partial = { acceptedEventIds: ['a'], retryableEventIds: ['b'], rejectedEventIds: [], retryAfterMs: 1500 };

test('publishes the same factories for ESM and CommonJS without sending on construction', () => {
  const cjs = createRequire(import.meta.url)('logline-server-reporter');
  assert.equal(typeof cjs.createLoglineServerReporter, 'function');
  const reporter = createLoglineServerReporter({ ...options, fetch: () => assert.fail('Unexpected fetch') });
  reporter.dispose();
});

test('preserves proxy prefix and IDs, sending the key only in Authorization', async () => {
  let calls = 0;
  const transport = createLoglineServerTransport({
    ...options,
    fetch: async (url, init) => {
      calls++;
      assert.equal(url, 'https://logs.example.test/proxy/api/v1/logs');
      assert.deepEqual(init.headers, { authorization: `Bearer ${key}`, 'content-type': 'application/json' });
      assert.equal(init.signal, ctx.signal);
      assert.equal(init.redirect, 'error');
      assert.equal(init.credentials, 'omit');
      assert.deepEqual(JSON.parse(init.body), { projectId, events: batch });
      return Response.json(partial);
    },
  });
  assert.deepEqual(await transport.send(batch, ctx), partial);
  assert.equal(calls, 1);
});

test('retries transient responses, honors cooldowns and permanently rejects permanent errors', async () => {
  for (const status of [401, 403, 413, 422, 408, 425, 429, 500, 503]) {
    const transient = [408, 425, 429, 500, 503].includes(status);
    const transport = createLoglineServerTransport({
      ...options,
      fetch: async () => new Response(null, { status, headers: { 'Retry-After': '2' } }),
    });
    assert.deepEqual(await transport.send(batch, ctx), {
      acceptedEventIds: [],
      retryableEventIds: transient ? ['a', 'b'] : [],
      rejectedEventIds: transient ? [] : ['a', 'b'],
      retryAfterMs: 2000,
    });
  }
});

test('does not send an already cancelled batch', async () => {
  const transport = createLoglineServerTransport({ ...options, fetch: async () => assert.fail('Unexpected fetch') });
  await assert.rejects(transport.send(batch, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('retains the ID partition on durable acceptance, quota exhaustion and intake backpressure', async () => {
  for (const status of [202, 429, 503]) {
    const transport = createLoglineServerTransport({
      ...options,
      fetch: async () => Response.json(partial, { status, headers: { 'Retry-After': '2' } }),
    });
    assert.deepEqual(await transport.send(batch, ctx), { ...partial, retryAfterMs: 2000 });
  }
});

test('only requests keepalive for eligible lifecycle requests including UTF-8 envelope overhead', async () => {
  const flags = [];
  const transport = createLoglineServerTransport({
    ...options,
    fetch: async (_url, init) => {
      flags.push(init.keepalive);
      return Response.json(partial, { status: 202 });
    },
  });
  await transport.send(batch, ctx);
  await transport.send(batch, { ...ctx, keepalive: true });
  await transport.send([{ ...batch[0], message: '🚀'.repeat(16_384) }], { ...ctx, keepalive: true });
  assert.deepEqual(flags, [false, true, false]);
});

test('an otherwise idle Node process drains a sparse batch before natural exit', async () => {
  const source = `
    import { createLoglineServerReporter } from 'logline-server-reporter';
    const reporter = createLoglineServerReporter({
      dsn: ${JSON.stringify(dsn)},
      reporting: { flushIntervalMs: 60_000 },
      fetch: async (_url, { body, keepalive }) => {
        const { events } = JSON.parse(body);
        console.log(JSON.stringify({ messages: events.map((event) => event.message), keepalive }));
        return Response.json({ acceptedEventIds: events.map((event) => event.id), rejectedEventIds: [], retryableEventIds: [] }, { status: 202 });
      },
    });
    reporter.onLog({ level: 'LOG', timestamp: { epochMs: 1, sequence: 0, stableTimeMs: 1 }, formattedArgs: ['last event'] });
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', source], {
    cwd: new URL('..', import.meta.url),
    timeout: 5000,
  });
  assert.deepEqual(JSON.parse(stdout), { messages: ['last event'], keepalive: true });
});

test('fails closed on an invalid acknowledgement; never treats HTTP success alone as delivery', async () => {
  for (const body of [
    'not json',
    '{}',
    JSON.stringify({ ...partial, retryAfterMs: -1 }),
    ' '.repeat(1024 * 1024 + 1),
  ]) {
    const transport = createLoglineServerTransport({ ...options, fetch: async () => new Response(body) });
    await assert.rejects(transport.send(batch, ctx));
  }
});

test('rejects malformed DSNs before sending, without leaking keys in parser diagnostics', () => {
  for (const invalid of [
    undefined,
    null,
    '',
    'not a url',
    dsn.replace('https:', 'http:'),
    dsn.replace('https:', 'ftp:'),
    dsn.replace(key, ''),
    dsn.replace(key, 'llpat_' + 'b'.repeat(43)),
    dsn.replace(key, key.slice(0, -1)),
    dsn.replace(key, key + ':'),
    dsn.replace(key, key + ':password'),
    dsn.replace(projectId, 'billing'),
    dsn + '?',
    dsn + '#',
    dsn + '?k=' + key,
    dsn + '#fragment',
    dsn + '/',
    dsn.replace('logs.example.test', 'local host'),
    dsn.replace('logs.example.test', 'logs.example.test:bad'),
    dsn.replace('/proxy/', `/${key}/`),
    dsn.replace('logs.example.test', key + '.invalid'),
  ]) {
    assert.throws(
      () => createLoglineServerTransport({ dsn: invalid }),
      (error) => error instanceof TypeError && !error.message.includes(key) && !JSON.stringify(error).includes(key),
    );
  }
});

test('accepts only loopback deployments over HTTP and preserves deployment prefixes', async () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const transport = createLoglineServerTransport({
      dsn: `http://${key}@${host}:4318/${projectId}`,
      fetch: async (url) => {
        assert.equal(url, `http://${host}:4318/api/v1/logs`);
        return Response.json(partial);
      },
    });
    await transport.send(batch, ctx);
  }
});

test('compresses eligible payloads with gzip when opted in and skips tiny incompressible envelopes', async () => {
  const seen = [];
  const transport = createLoglineServerTransport({
    ...options,
    compression: 'gzip',
    fetch: async (_url, init) => {
      seen.push(init);
      if (init.headers['content-encoding'] === 'gzip') {
        const decompressed = await new Response(
          new Blob([init.body]).stream().pipeThrough(new DecompressionStream('gzip')),
        ).json();
        assert.equal(decompressed.projectId, projectId);
        assert.equal(decompressed.events.length, 10);
      }
      return Response.json({
        acceptedEventIds: seen.length === 1 ? ['a', 'b'] : Array.from({ length: 10 }, (_, i) => `g-${i}`),
        retryableEventIds: [],
        rejectedEventIds: [],
      });
    },
  });
  // Small 2-event batch stays uncompressed (< 256 bytes or no savings).
  await transport.send(batch, ctx);
  assert.equal(seen[0].headers['content-encoding'], undefined);
  // Larger repetitive batch compresses with Content-Encoding: gzip.
  const large = Array.from({ length: 10 }, (_, i) => ({
    id: `g-${i}`,
    level: 'LOG',
    timestamp: 1700000000000 + i,
    message: 'Synthetic compressible observation '.repeat(12),
  }));
  await transport.send(large, { ...ctx, keepalive: true });
  assert.equal(seen[1].headers['content-encoding'], 'gzip');
  assert.equal(seen[1].keepalive, true);
  assert.throws(() => createLoglineServerTransport({ ...options, compression: 'br' }), TypeError);
});

test('does not surface echoed credentials in fetch or response parsing errors', async () => {
  for (const fetch of [
    () => {
      throw new Error(key);
    },
    () => new Response(key),
  ]) {
    const transport = createLoglineServerTransport({ dsn, fetch });
    await assert.rejects(
      transport.send(batch, ctx),
      (error) => error instanceof Error && !error.stack.includes(key) && !error.cause,
    );
  }
});
