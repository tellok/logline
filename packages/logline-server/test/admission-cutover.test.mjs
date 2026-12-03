import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import { waitFor } from './wait-for.mjs';
import test from 'node:test';
import pg from 'pg';
import { digest } from '../src/auth.mjs';
import { migrate } from '../src/db.mjs';
import { startServer } from '../src/server.mjs';

// Sever all existing and new query-store sockets while leaving the intake endpoint reachable.
async function databaseSwitch(target) {
  const sockets = new Set();
  let online = true;
  const server = createServer((incoming) => {
    if (!online) return incoming.destroy();
    const upstream = createConnection({ host: target.hostname, port: Number(target.port || 5432) });
    for (const [a, b] of [
      [incoming, upstream],
      [upstream, incoming],
    ]) {
      sockets.add(a);
      a.on('error', () => a.destroy());
      a.on('close', () => {
        sockets.delete(a);
        b.destroy();
      });
      a.pipe(b);
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return {
    get url() {
      const proxied = new URL(target);
      proxied.hostname = '127.0.0.1';
      proxied.port = String(server.address().port);
      proxied.searchParams.delete('host');
      proxied.searchParams.delete('port');
      return proxied;
    },
    disconnect() {
      online = false;
      for (const socket of sockets) socket.destroy();
    },
    reconnect() {
      online = true;
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

test(
  'cutover preserves live and revoked keys and receipts; a warm replica admits to capacity through a full query-store outage',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 60000 },
  async (t) => {
    const suffix = randomBytes(8).toString('hex');
    const stores = [];
    async function store(endpoint, role) {
      const root = new pg.Pool({ connectionString: endpoint });
      const schema = 'cutover_' + role + '_' + suffix;
      await root.query(`CREATE SCHEMA ${schema}`);
      const url = new URL(endpoint);
      url.searchParams.set('options', '-csearch_path=' + schema);
      const pool = new pg.Pool({ connectionString: url.href });
      stores.push({ root, pool, schema });
      return { pool, url };
    }
    let app, gate, intakeGate;
    t.after(async () => {
      await app?.close();
      await gate?.close();
      await intakeGate?.close();
      for (const { root, pool, schema } of stores) {
        await pool.end();
        await root.query(`DROP SCHEMA ${schema} CASCADE`);
        await root.end();
      }
    });
    const final = await store(process.env.TEST_DATABASE_URL, 'final');
    const intake = await store(process.env.TEST_INTAKE_DATABASE_URL ?? process.env.TEST_DATABASE_URL, 'intake');
    await migrate(final.pool);
    const projectId = (
      await final.pool.query("INSERT INTO projects(slug,display_name) VALUES ('legacy','Legacy') RETURNING project_id")
    ).rows[0].project_id;
    const keys = [];
    for (const revoked of [false, true]) {
      const secret = 'llpk_' + randomBytes(32).toString('base64url');
      const keyId = (
        await final.pool.query(
          'INSERT INTO project_keys(project_id,name,secret_digest,revoked_at) VALUES ($1,$2,$3,CASE WHEN $4 THEN now() END) RETURNING key_id',
          [projectId, 'legacy', digest(secret), revoked],
        )
      ).rows[0].key_id;
      keys.push({ secret, keyId });
    }
    const event = (id) => ({ id, timestamp: 100, level: 'LOG', message: id });
    await final.pool.query(
      "INSERT INTO log_events(project_id,event_id,ingest_key_id,level,timestamp_ms,message,fields,context,event) VALUES ($1,'old',$2,'LOG',100,'original','{}','{}',$3)",
      [projectId, keys[0].keyId, event('old')],
    );
    await final.pool.query(
      "INSERT INTO log_ingest_quota(project_id,window_start,events,bytes) VALUES ($1,date_trunc('minute',clock_timestamp()),1,100)",
      [projectId],
    );
    gate = await databaseSwitch(final.url);
    const proxied = gate.url;
    intakeGate = await databaseSwitch(intake.url);
    const env = {
      DATABASE_URL: proxied.href,
      INTAKE_DATABASE_URL: intakeGate.url.href,
      LOGLINE_ADMIN_TOKEN: randomBytes(32).toString('hex'),
      HOST: '127.0.0.1',
      PORT: '0',
      MANAGEMENT_PORT: '0',
      INTAKE_MAX_EVENTS: '2',
      WORKER_CONCURRENCY: '2',
      WORKER_FLUSH_MS: '20',
      WORKER_RETRY_MS: '25',
      WORKER_RETRY_MAX_MS: '100',
    };
    const upload = (ids, secret = keys[0].secret) =>
      fetch(`http://127.0.0.1:${app.server.address().port}/api/v1/logs`, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
        body: JSON.stringify({ projectId, events: ids.map(event) }),
      });
    app = await startServer({ env });
    const getQuota = async () =>
      (await intake.pool.query('SELECT events::int,bytes::int FROM log_intake_quota WHERE project_id=$1', [projectId]))
        .rows;
    const beforeReplay = await getQuota();
    const currentWindow = await final.pool.query(
      "SELECT 1 FROM log_ingest_quota WHERE window_start=date_trunc('minute',clock_timestamp())",
    );
    if (currentWindow.rowCount) assert.deepEqual(beforeReplay, [{ events: 1, bytes: 100 }]);
    assert.equal((await upload(['old'])).status, 202);
    // Admission may initialize a fresh zero counter if the minute rolled before bootstrap.
    assert.equal((await getQuota())[0].events, beforeReplay[0]?.events ?? 0);
    gate.disconnect();
    assert.equal((await upload(['one'])).status, 202);
    await app.close();
    const different = new URL(proxied);
    different.searchParams.set('host', '127.0.0.2');
    await assert.rejects(startServer({ env: { ...env, DATABASE_URL: different.href } }), /different query database/);
    app = await startServer({ env });
    const ready = (listener) => fetch(`http://127.0.0.1:${listener.address().port}/ready`);
    assert.equal((await ready(app.server)).status, 200);
    assert.equal((await ready(app.managementServer)).status, 503);
    assert.equal((await upload(['denied'], keys[1].secret)).status, 401);
    assert.equal((await upload(['two'])).status, 202);
    const full = await upload(['three']);
    assert.ok([429, 503].includes(full.status));
    assert.ok(Number(full.headers.get('retry-after')) >= 1);
    assert.deepEqual((await full.json()).retryableEventIds, ['three']);
    assert.equal((await final.pool.query('SELECT count(*)::int AS n FROM log_events')).rows[0].n, 1);
    gate.reconnect();
    const { rows } = await waitFor(
      () => final.pool.query('SELECT event_id,message,ingest_key_id FROM log_events ORDER BY event_id'),
      ({ rowCount }) => rowCount === 3,
      'Backlog did not reach the recovered query database',
    );
    assert.deepEqual(
      rows.map((r) => [r.event_id, r.message, r.ingest_key_id]),
      [
        ['old', 'original', keys[0].keyId],
        ['one', 'one', keys[0].keyId],
        ['two', 'two', keys[0].keyId],
      ],
    );
    await waitFor(
      () => intake.pool.query('SELECT coalesce(sum(events), 0)::int AS events FROM log_intake_capacity'),
      ({ rows }) => rows[0].events === 0,
      'Worker did not checkpoint its recovered batch',
    );
    intakeGate.disconnect();
    const unavailable = await upload(['three']);
    assert.equal(unavailable.status, 503);
    assert.ok(Number(unavailable.headers.get('retry-after')) >= 1);
    assert.equal((await unavailable.json()).acceptedEventIds, undefined);
    assert.equal((await ready(app.server)).status, 503);
    assert.equal((await ready(app.managementServer)).status, 200);
    intakeGate.reconnect();
    assert.equal((await upload(['three'])).status, 202);
    await waitFor(
      () => final.pool.query("SELECT event_id FROM log_events WHERE event_id='three'"),
      ({ rowCount }) => rowCount === 1,
      'Retry did not reach the query database',
    );
  },
);
