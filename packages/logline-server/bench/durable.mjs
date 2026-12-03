// Matched localhost benchmark of the actual HTTP entry points. Creates and drops only its own random databases.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { observePressure } from './durable-observer.mjs';

const [mode, entryArg] = process.argv.slice(2);
assert(['direct', 'durable'].includes(mode), 'Usage: node bench/durable.mjs <direct|durable> [server.mjs]');
const entry = await realpath(entryArg ?? fileURLToPath(new URL('../src/server.mjs', import.meta.url)));
const pool = (connectionString) => new pg.Pool({ connectionString, connectionTimeoutMillis: 4000 });
function maintenance(url) {
  const parsed = new URL(url);
  assert(['postgres:', 'postgresql:'].includes(parsed.protocol), 'Use a PostgreSQL database URL');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname), 'Use a local disposable PostgreSQL instance');
  return { url: parsed, db: pool(parsed.href) };
}
const root = maintenance(process.env.BENCH_DATABASE_URL);
const intakeRoot =
  mode === 'durable' && process.env.BENCH_INTAKE_DATABASE_URL
    ? maintenance(process.env.BENCH_INTAKE_DATABASE_URL)
    : root;
const created = [];
const admin = randomBytes(32).toString('hex');
const profile = {
  projects: 4,
  eventsPerBatch: 50,
  padding: 192,
  writers: 6,
  steadyBatches: 720,
  steadyBatchesPerSecond: 24,
  burstBatches: 96,
  capacityBatches: 7200,
  outageBatches: 12,
  outageMs: 6250,
  queryIntervalMs: 100,
  queryClients: 2,
  monitorMs: 100,
};
const workerConcurrency = Number(process.env.BENCH_WORKER_CONCURRENCY ?? 3);
assert(
  Number.isSafeInteger(workerConcurrency) && workerConcurrency >= 1 && workerConcurrency <= 16,
  'BENCH_WORKER_CONCURRENCY must be between 1 and 16',
);
const expectedStatus = mode === 'direct' ? 200 : 202;
let child,
  exited,
  db,
  intakeDB,
  origin,
  reader,
  prevEvents = 0;
const cancellation = new AbortController();
function interrupt() {
  cancellation.abort(Error('Benchmark interrupted'));
  child?.kill('SIGTERM');
}
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
const deadline = () => AbortSignal.any([cancellation.signal, AbortSignal.timeout(15000)]);
const projects = [];
const digest = (data) => createHash('sha256').update(data).digest('hex');

async function database(suffix, maintenance) {
  const name = 'logline_bench_' + randomBytes(8).toString('hex') + '_' + suffix;
  await maintenance.db.query('CREATE DATABASE ' + name);
  created.push({ name, db: maintenance.db });
  const url = new URL(maintenance.url);
  url.pathname = '/' + name;
  return url.href;
}

async function serve(url, intakeUrl) {
  child = spawn(process.execPath, [entry], {
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: url,
      LOGLINE_ADMIN_TOKEN: admin,
      HOST: '127.0.0.1',
      PORT: '0',
      INGEST_CONCURRENCY: '16',
      QUERY_CONCURRENCY: '8',
      PROJECT_EVENTS_PER_MINUTE: '1000000',
      PROJECT_BYTES_PER_MINUTE: '1000000000',
      ...(intakeUrl && {
        INTAKE_DATABASE_URL: intakeUrl,
        INTAKE_MAX_EVENTS: '500000',
        INTAKE_MAX_BYTES: '536870912',
        WORKER_CONCURRENCY: String(workerConcurrency),
        WORKER_BATCH_EVENTS: '500',
        WORKER_BATCH_BYTES: '1048576',
        WORKER_FLUSH_MS: '50',
        WORKER_RETRY_MS: '100',
        WORKER_RETRY_MAX_MS: '1000',
      }),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  exited = new Promise((done) => child.once('exit', (code) => done(code)));
  const lines = createInterface({ input: child.stdout });
  for await (const line of lines) {
    const match = line.match(/listening on port (\d+)/);
    if (match) return 'http://127.0.0.1:' + match[1];
  }
  throw Error('Benchmark server exited before binding the HTTP listener');
}

async function call(path, token, body, method = 'POST') {
  const result = await fetch(origin + path, {
    method,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: deadline(),
  });
  const data = result.status === 204 ? undefined : await result.json();
  return { status: result.status, data, retry: Number(result.headers.get('retry-after') ?? 0) };
}
async function manage(path, body, method) {
  const { status, data } = await call('/api/v1/admin/' + path, admin, body, method);
  assert.ok(status >= 200 && status < 300, 'Fixture setup: ' + path + ' ' + status);
  return data;
}
async function setup() {
  const { userId } = await manage('users', { displayName: 'Synthetic benchmark reader' });
  reader = (await manage('users/' + userId + '/tokens', { scopes: ['logs:read'] })).secret;
  for (let i = 0; i < profile.projects; i++) {
    const { projectId } = await manage('projects', { slug: 'bench-' + i, displayName: 'Synthetic ' + i });
    await manage('projects/' + projectId + '/members/' + userId, { permissions: ['logs:read'] }, 'PUT');
    const { key } = await manage('projects/' + projectId + '/keys', { name: 'Synthetic benchmark writer' });
    projects.push({ projectId, key });
  }
}
const round = (n) => Number(n.toFixed(2));
function summary(ms) {
  const sorted = [...ms].sort((a, b) => a - b);
  const rank = (p) => (sorted.length ? round(sorted[Math.ceil(p * sorted.length) - 1]) : null);
  return { n: ms.length, p50: rank(0.5), p95: rank(0.95), p99: rank(0.99) };
}
function batch(name, n, ts) {
  const project = projects[n % projects.length];
  const events = Array.from({ length: profile.eventsPerBatch }, (_, i) => ({
    id: name + '-' + String(n).padStart(5, '0') + '-' + String(i).padStart(2, '0'),
    timestamp: ts,
    level: i % 10 ? 'LOG' : 'ERROR',
    message: 'Synthetic order update ' + 'x'.repeat(profile.padding),
    tags: { service: 'checkouts' },
    fields: { durationMs: i + 10 },
    context: { environment: 'bench', traceId: 'trace-' + (n % 64) },
  }));
  const body = { projectId: project.projectId, events };
  return { body, key: project.key, bytes: Buffer.byteLength(JSON.stringify(body)) };
}

async function metrics() {
  const res = await fetch(origin + '/metrics', {
    headers: { authorization: 'Bearer ' + admin },
    signal: deadline(),
  });
  assert.equal(res.status, 200);
  const gauges = Object.fromEntries(
    [...(await res.text()).matchAll(/^(logline_\w+) (\d+)$/gm)].map((m) => [m[1], Number(m[2])]),
  );
  assert.ok('logline_ingest_backlog' in gauges, 'Missing intake depth in metrics');
  return gauges;
}
async function visible(projectId, eventId) {
  const until = performance.now() + 300000;
  let wait = 40;
  while (performance.now() < until) {
    const r = await call('/api/v1/explorer/detail', reader, { projectId, eventId });
    if (r.status === 200) {
      assert.equal(r.data.item.eventId, eventId);
      return performance.now();
    }
    assert.ok([404, 429, 503].includes(r.status), 'Visibility probe for acknowledged event: ' + r.status);
    await delay(wait);
    wait = Math.min(250, wait * 2);
  }
  throw Error('Acknowledged event did not become visible');
}

async function phase(name, batches) {
  const isSteady = name === 'steady',
    paused = name === 'outage';
  const events = batches * profile.eventsPerBatch,
    expected = prevEvents + events;
  const timestamp = Date.now() - batches;
  const input = (n) => batch(name, n, timestamp + n);
  const before = await metrics();
  const stopObserving = await observePressure(child.pid, { final: db, ...(intakeDB && { intake: intakeDB }) });
  let pressure;
  const stats = { initial: {}, retry: {}, replay: {}, query: {}, queryErrorCodes: {} },
    acks = [],
    attempts = [],
    visibility = [],
    queries = [],
    probes = [],
    retry = [];
  let firstPassEvents = 0,
    firstPassBytes = 0,
    whilePaused = 0,
    peakDepth = 0,
    peakBytes = 0,
    newVisibleDuringWriteStall,
    released = Infinity,
    running = true,
    next = 0;
  const backgroundErrors = [];
  // Attach a handler immediately so observer failures still pass through database cleanup.
  const watch = (task) =>
    task.catch((error) => {
      backgroundErrors.push(error);
    });
  let stalled;
  if (paused) {
    stalled = await db.connect();
    await stalled.query('BEGIN');
    await stalled.query('LOCK TABLE log_events IN SHARE MODE');
  }
  const start = performance.now();
  const release = paused
    ? delay(profile.outageMs).then(async () => {
        try {
          const count = await stalled.query('SELECT count(*)::int AS count FROM log_events');
          newVisibleDuringWriteStall = count.rows[0].count - prevEvents;
          assert.equal(newVisibleDuringWriteStall, 0);
          released = performance.now();
          await stalled.query('COMMIT');
        } finally {
          stalled.release();
        }
      })
    : Promise.resolve();
  const mark = (scope, status) => {
    stats[scope][status] = (stats[scope][status] ?? 0) + 1;
  };
  async function upload(index, pass) {
    const { body, key, bytes } = input(index),
      sent = performance.now();
    const r = await call('/api/v1/logs', key, body),
      now = performance.now();
    mark(pass, r.status);
    if (pass === 'initial') attempts.push(now - sent);
    if (r.status !== expectedStatus) {
      assert.ok([429, 503].includes(r.status), 'Unexpected upload status ' + r.status);
      assert.ok(r.retry > 0, 'Retryable response missing Retry-After');
      return r.retry;
    }
    assert.deepEqual([...r.data.acceptedEventIds].sort(), body.events.map((e) => e.id).sort());
    assert.deepEqual(r.data.rejectedEventIds, []);
    if (pass === 'initial') {
      firstPassEvents += body.events.length;
      firstPassBytes += bytes;
      acks.push(now - sent);
      if (paused && now < released) whilePaused += body.events.length;
      if (index % (name === 'capacity' ? Math.ceil(batches / 7) : 9) === 0)
        probes.push(watch(visible(body.projectId, body.events[0].id).then((at) => visibility.push(at - now))));
    }
    return 0;
  }
  async function writer() {
    while (next < batches) {
      const n = next++;
      if (isSteady) await delay(Math.max(0, start + (n * 1000) / profile.steadyBatchesPerSecond - performance.now()));
      const seconds = await upload(n, 'initial');
      if (seconds) retry.push({ n, after: performance.now() + seconds * 1000 });
    }
  }
  async function queryLoop(i) {
    let due = start + (i * profile.queryIntervalMs) / profile.queryClients,
      seq = i;
    while (running) {
      await delay(Math.max(0, due - performance.now()));
      if (!running) return;
      const projectId = projects[seq % projects.length].projectId;
      const query = {
        projectIds: [projectId],
        range: { last: '1h' },
        where: { field: 'level', op: 'eq', value: 'ERROR' },
      };
      const op = ['rows', 'groups', 'series'][seq++ % 3],
        body = { query, limit: 25 };
      if (op === 'rows') body.columns = ['timestamp', 'level', 'message'];
      else body.groupBy = ['level'];
      if (op === 'series') body.intervalSeconds = 300;
      const at = performance.now(),
        r = await call('/api/v1/explorer/' + op, reader, body);
      mark('query', r.status);
      if (r.status !== 200) {
        assert.ok([429, 503].includes(r.status), 'Unexpected Explorer query status ' + r.status);
        mark('queryErrorCodes', r.data.error?.code ?? String(r.status));
      }
      queries.push(performance.now() - at);
      due = Math.max(due + profile.queryIntervalMs, performance.now());
    }
  }
  let sampling = true;
  const monitor = watch(
    (async () => {
      while (sampling) {
        const counters = await metrics();
        peakDepth = Math.max(peakDepth, counters.logline_ingest_backlog);
        peakBytes = Math.max(peakBytes, counters.logline_ingest_backlog_bytes ?? 0);
        await delay(profile.monitorMs);
      }
    })(),
  );
  const readers = watch(Promise.all(Array.from({ length: profile.queryClients }, (_, i) => queryLoop(i))));
  let firstEnd, drained, lastAck;
  try {
    await Promise.all(Array.from({ length: profile.writers }, writer));
    firstEnd = performance.now();
    await release;
    for (const { n, after } of retry) {
      await delay(Math.max(0, after - performance.now()));
      let wait = await upload(n, 'retry'),
        tries = 0;
      while (wait && ++tries < 15) {
        await delay(wait * 1000);
        wait = await upload(n, 'retry');
      }
      assert.equal(wait, 0, 'Failed to accept a retryable batch');
    }
    lastAck = retry.length ? performance.now() : firstEnd;
    do {
      if ((await metrics()).logline_ingest_backlog === 0) {
        const r = await db.query('SELECT count(*)::int AS count FROM log_events');
        if (r.rows[0].count === expected) break;
      }
      assert.ok(performance.now() - lastAck < 300000, 'Backlog did not drain');
      await delay(40);
    } while (true);
    drained = performance.now();
    running = false;
    await Promise.all([readers, ...probes]);
  } finally {
    running = false;
    sampling = false;
    pressure = await stopObserving();
    await Promise.allSettled([release, readers, monitor, ...probes]);
  }
  if (backgroundErrors.length) throw backgroundErrors[0];
  // Replay one acknowledged envelope, then prove exact project/event identities and the public aggregate.
  assert.equal(await upload(0, 'replay'), 0, 'Replay was refused after drain');
  const replayStart = performance.now();
  while ((await metrics()).logline_ingest_backlog) {
    assert.ok(performance.now() - replayStart < 90000, 'Replay did not drain');
    await delay(40);
  }
  const stored = await db.query('SELECT project_id,event_id FROM log_events WHERE event_id LIKE $1', [name + '-%']);
  const pairs = new Set(stored.rows.map((r) => r.project_id + '/' + r.event_id));
  let missing = 0;
  for (let n = 0; n < batches; n++) {
    const { body } = input(n);
    missing += body.events.filter((e) => !pairs.has(body.projectId + '/' + e.id)).length;
  }
  assert.equal(missing, 0);
  assert.equal(stored.rowCount, events);
  assert.equal(pairs.size, events);
  const all = await call('/api/v1/explorer/groups', reader, { query: { range: { last: '1h' } } });
  assert.equal(all.status, 200);
  assert.equal(all.data.items[0].value, expected);
  prevEvents = expected;
  const seconds = (firstEnd - start) / 1000;
  const after = await metrics();
  const worker = Object.fromEntries(
    ['logline_worker_batches_total', 'logline_worker_processed_total', 'logline_worker_retries_total']
      .filter((k) => k in after)
      .map((k) => [k, after[k] - before[k]]),
  );
  return {
    offered: events,
    firstPassAcknowledged: firstPassEvents,
    retriedEvents: retry.length * profile.eventsPerBatch,
    ...(paused && {
      acknowledgedDuringWriteStall: whilePaused,
      newVisibleDuringWriteStall,
      writeStallMs: round(released - start),
      recoveryFromReleaseMs: round(drained - released),
    }),
    bodyBytesAcknowledged: firstPassBytes,
    uploadSeconds: round(seconds),
    intakeEventsPerSecond: round(firstPassEvents / seconds),
    intakeBytesPerSecond: round(firstPassBytes / seconds),
    initialAttemptMs: summary(attempts),
    uploadAckMs: summary(acks),
    ackToExplorerVisibleMs: summary(visibility),
    queryRequestsPerSecond: round((1000 * queries.length) / (drained - start)),
    successfulQueryRequestsPerSecond: round((1000 * (stats.query[200] ?? 0)) / (drained - start)),
    queryMs: summary(queries),
    peakPendingEvents: peakDepth,
    peakPendingBytes: peakBytes,
    worker,
    drainMs: round(drained - lastAck),
    fullyVisibleEventsPerSecond: round((1000 * events) / (drained - start)),
    pressure,
    storedIdentities: stored.rowCount,
    missing,
    duplicates: stored.rowCount - pairs.size,
    aggregateRows: all.data.items[0].value,
    statuses: stats,
  };
}

try {
  const code = {};
  for (const name of (await readdir(dirname(entry)))
    .sort()
    .filter((name) => name.endsWith('.mjs') || name.endsWith('.sql'))) {
    code[name] = digest(await readFile(resolve(dirname(entry), name)));
  }
  const url = await database('final', root);
  db = pool(url);
  const intakeUrl = mode === 'durable' ? await database('intake', intakeRoot) : undefined;
  if (intakeUrl) intakeDB = pool(intakeUrl);
  origin = await serve(url, intakeUrl);
  await setup();
  const phases = {};
  for (const [name, n] of [
    ['warmup', 16],
    ['steady', profile.steadyBatches],
    ['burst', profile.burstBatches],
    ['outage', profile.outageBatches],
    ['capacity', profile.capacityBatches],
  ]) {
    process.stderr.write('Running ' + mode + ' ' + name + '\n');
    phases[name] = await phase(name, n);
    process.stderr.write(
      name +
        ' acknowledged ' +
        phases[name].intakeEventsPerSecond +
        ' events/s, visible and empty ' +
        phases[name].fullyVisibleEventsPerSecond +
        ' events/s\n',
    );
  }
  const {
    rows: [pgSettings],
  } = await db.query(
    "SELECT version(), current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS synchronous_commit",
  );
  console.log(
    JSON.stringify(
      {
        mode,
        topology: mode === 'direct' ? 'direct' : intakeRoot === root ? 'same-instance' : 'separate-instances',
        ...(mode === 'durable' && { workerConcurrency }),
        profile,
        node: process.version,
        postgres: pgSettings,
        code,
        phases,
      },
      null,
      2,
    ),
  );
} finally {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await exited;
  }
  if (db) await db.end();
  if (intakeDB) await intakeDB.end();
  try {
    for (const { name, db } of created.reverse()) await db.query('DROP DATABASE ' + name + ' WITH (FORCE)');
  } finally {
    await root.db.end();
    if (intakeRoot !== root) await intakeRoot.db.end();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}
