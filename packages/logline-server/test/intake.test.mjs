import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { digest } from '../src/auth.mjs';
import { migrate } from '../src/db.mjs';
import { replayCommand } from '../src/intake-replay.mjs';
import {
  createIntakeAdmission,
  migrateIntake,
  receive,
  drainIntake,
  intakeStats,
  replayIntake,
  pruneIntakeReceipts,
  startIntakeWorker,
} from '../src/intake.mjs';

const options = { skip: !process.env.TEST_DATABASE_URL, timeout: 30000 };
const base = {
  queueEvents: 20,
  queueBytes: 1048576,
  workerBatchEvents: 10,
  workerBatchBytes: 65536,
  workerFlushMs: 50,
  workerRetryMs: 30,
  workerRetryMaxMs: 100,
  projectEvents: 1000,
  projectBytes: 1048576,
  days: 30,
};
const event = (id, message = id) => ({
  id,
  timestamp: 1700000000000,
  level: 'LOG',
  message,
  tags: { service: 'synthetic' },
});

async function fixture(t) {
  const db = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const schema = 'intake_test_' + randomBytes(6).toString('hex');
  const makePool = (name) => {
    const u = new URL(process.env.TEST_DATABASE_URL);
    u.searchParams.set('options', '-csearch_path=' + name);
    return new pg.Pool({ connectionString: u.href });
  };
  const intake = makePool(schema),
    final = makePool(schema + '_final');
  t.after(async () => {
    await Promise.all([intake.end(), final.end()]);
    try {
      await db.query(`DROP SCHEMA IF EXISTS ${schema},${schema}_final CASCADE`);
    } finally {
      await db.end();
    }
  });
  await db.query(`CREATE SCHEMA ${schema}; CREATE SCHEMA ${schema}_final`);
  await Promise.all([migrateIntake(intake), migrate(final)]);
  const project = randomUUID(),
    key = randomUUID(),
    token = 'llpk_' + randomBytes(32).toString('base64url');
  await final.query("INSERT INTO projects(project_id,slug,display_name) VALUES($1,'intake','Synthetic intake')", [
    project,
  ]);
  await final.query("INSERT INTO project_keys(key_id,project_id,name,secret_digest) VALUES($1,$2,'synthetic',$3)", [
    key,
    project,
    digest(token),
  ]);
  await intake.query('INSERT INTO log_intake_keys(key_id,project_id,secret_digest) VALUES($1,$2,$3)', [
    key,
    project,
    digest(token),
  ]);
  const send = (records, config = base) =>
    receive(intake, token, project, { projectId: project, events: records }, config);
  const drain = (config = base, hooks) => drainIntake(intake, final, config, hooks);
  return { intake, final, project, key, token, send, drain };
}

test(
  'admission authenticates its local mirror, preserves first receipt, and separates quotas, capacity and rejection',
  options,
  async (t) => {
    const { intake, final, project, token, send, drain } = await fixture(t);
    const config = { ...base, queueEvents: 2 };
    const initial = await Promise.all([send([event('one')], config), send([event('one')], config)]);
    assert.equal(initial[0].inserted + initial[1].inserted, 1);
    assert.equal((await final.query('SELECT count(*)::int AS n FROM log_events')).rows[0].n, 0);
    const mixed = await send(
      [event('one', 'changed'), event('two'), event('three'), { ...event('bad'), level: 'bad' }],
      config,
    );
    assert.equal(mixed.status, 503);
    assert.deepEqual(mixed.body, {
      acceptedEventIds: ['one', 'two'],
      retryableEventIds: ['three'],
      rejectedEventIds: ['bad'],
      retryAfterMs: 1000,
    });
    const limited = await send([event('one'), event('three'), event('four')], { ...config, projectEvents: 3 });
    assert.equal(limited.status, 429);
    assert.deepEqual(limited.body.acceptedEventIds, ['one']);
    assert.deepEqual(limited.body.retryableEventIds, ['three', 'four']);
    const batch = await drain();
    assert.equal(batch.processed, 2);
    assert.equal(batch.inserted, 2);
    assert.equal((await send([event('one', 'changed')])).inserted, 0);
    assert.equal((await final.query("SELECT message FROM log_events WHERE event_id='one'")).rows[0].message, 'one');
    assert.equal((await intakeStats(intake)).bytes, 0);
    assert.equal((await intake.query('SELECT events::int AS n FROM log_intake_quota')).rows[0].n, 2);
    const bytes = Buffer.byteLength(JSON.stringify(event('one')));
    const byBytes = await send([event('aaa'), event('bbb')], { ...base, queueBytes: bytes });
    assert.deepEqual(byBytes.body.acceptedEventIds, ['aaa']);
    assert.deepEqual(byBytes.body.retryableEventIds, ['bbb']);
    await assert.rejects(receive(intake, token, randomUUID(), { events: [event('x')] }, base), { status: 403 });
    await intake.query('UPDATE log_intake_keys SET revoked_at=now() WHERE project_id=$1', [project]);
    await assert.rejects(send([event('one')]), { status: 401 });
  },
);

test(
  'batch locks allow same-project receipt while the final store is blocked; outages retain raw inputs with retry',
  options,
  async (t) => {
    const { intake, final, send, drain } = await fixture(t);
    await send([event('a'), event('b')]);
    const lock = await final.connect();
    let releaseFetch;
    const fetched = new Promise((done) => {
      releaseFetch = done;
    });
    await lock.query('BEGIN; LOCK log_events IN SHARE MODE');
    const working = drain(base, { afterFetch: releaseFetch });
    try {
      await fetched;
      const result = await send([event('a'), event('c')]);
      assert.deepEqual(result.body.acceptedEventIds, ['a', 'c']);
      assert.equal((await intakeStats(intake)).pending, 3);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    assert.equal((await working).processed, 2);
    const unavailable = new pg.Pool({
      host: '127.0.0.1',
      port: 1,
      database: 'synthetic',
      connectionTimeoutMillis: 150,
    });
    try {
      assert.equal((await drainIntake(intake, unavailable, base)).retries, 1);
    } finally {
      await unavailable.end();
    }
    const backlog = await intakeStats(intake);
    assert.equal(backlog.pending, 1);
    assert.equal(backlog.retries, 1);
    const {
      rows: [retry],
    } = await intake.query("SELECT payload,attempts,failure_code FROM log_intake_queue WHERE 'c'=ANY(event_ids)");
    assert.equal(JSON.parse(retry.payload).id, 'c');
    assert.equal(retry.attempts, 1);
    assert.ok(retry.failure_code);
    await send([event('d')]);
    await delay(base.workerRetryMs + 10);
    assert.equal((await drain()).processed, 2);
    assert.equal((await intakeStats(intake)).pending, 0);
  },
);

test(
  'recovery after fetch, final commit and uncommitted cleanup preserves raw and never duplicates final writes',
  options,
  async (t) => {
    const { intake, final, send, drain, key } = await fixture(t);
    for (const phase of ['afterFetch', 'afterCommit', 'beforeCleanup']) {
      await send([event(phase), event(phase + '2')]);
      // Exit without returning through transaction() or running its rollback/finally paths.
      const program = `
        import pg from 'pg';
        import { drainIntake } from './src/intake.mjs';
        const { intake, final, config, phase }=JSON.parse(process.env.CRASH_FIXTURE);
        await drainIntake(new pg.Pool({connectionString:intake}), new pg.Pool({connectionString:final}),
          config,{[phase]:()=>process.exit(73)});
        process.exit(1);
      `;
      const child = spawn(process.execPath, ['--input-type=module', '-e', program], {
        cwd: new URL('../', import.meta.url),
        stdio: 'ignore',
        env: {
          ...process.env,
          CRASH_FIXTURE: JSON.stringify({
            intake: intake.options.connectionString,
            final: final.options.connectionString,
            phase,
            config: base,
          }),
        },
      });
      assert.equal((await once(child, 'exit'))[0], 73);
      const unresolved = await intake.query(
        'SELECT coalesce(sum(event_count), 0)::int AS n, bool_and(length(payload) > 0) AS ok FROM log_intake_queue',
      );
      assert.equal(unresolved.rows[0].n, 2);
      assert.equal(unresolved.rows[0].ok, true);
      const prior = await final.query('SELECT ingest_key_id FROM log_events WHERE event_id=$1', [phase]);
      assert.equal(prior.rowCount, phase === 'afterFetch' ? 0 : 1);
      const tag = await final.query('SELECT last_seen::text FROM project_tag_keys');
      const recovered = await drain();
      assert.equal(recovered.processed, 2);
      assert.equal(recovered.inserted, phase === 'afterFetch' ? 2 : 0);
      if (phase !== 'afterFetch')
        assert.deepEqual((await final.query('SELECT last_seen::text FROM project_tag_keys')).rows, tag.rows);
      assert.equal(
        (await final.query('SELECT ingest_key_id FROM log_events WHERE event_id=$1', [phase])).rows[0].ingest_key_id,
        key,
      );
    }
    assert.equal((await final.query('SELECT count(*)::int AS n FROM log_events')).rows[0].n, 6);
    assert.equal(
      (await final.query('SELECT coalesce(sum(event_count), 0)::int AS n FROM project_level_buckets')).rows[0].n,
      6,
    );
    const tagRange = await final.query(`SELECT first_seen=(SELECT min(received_at) FROM log_events) AS first_matches,
      last_seen=(SELECT max(received_at) FROM log_events) AS last_matches FROM project_tag_keys`);
    assert.deepEqual(tagRange.rows, [{ first_matches: true, last_matches: true }]);
    const counters = await intakeStats(intake);
    assert.equal(counters.processed, 6);
    assert.equal(counters.inserted, 6);
    assert.equal(counters.storedBytes, counters.insertedBytes);
    assert.equal((await intake.query('SELECT count(*)::int AS n FROM log_intake_queue')).rows[0].n, 0);
    assert.equal((await intake.query('SELECT count(*)::int AS n FROM log_intake_receipts')).rows[0].n, 6);
  },
);

test(
  'data-dependent final failures and malformed raw are quarantined individually and can be replayed',
  options,
  async (t) => {
    const { intake, final, project, send, drain } = await fixture(t);
    await final.query("ALTER TABLE log_events ADD CONSTRAINT synthetic_failure CHECK(message<>'poison')");
    await send([event('ok1'), event('bad', 'poison'), event('ok2')]);
    await send([event('malformed')]);
    await intake.query("UPDATE log_intake_queue SET payload='invalid' WHERE 'malformed'=ANY(event_ids)");
    const first = await drain();
    assert.equal(first.processed, 2);
    assert.equal(first.quarantined, 2);
    assert.equal((await intakeStats(intake)).quarantined, 2);
    const { rows } = await intake.query(
      'SELECT event_id,raw,failure_code FROM log_intake_quarantine ORDER BY event_id',
    );
    assert.equal(rows[0].failure_code, 'final_23514');
    assert.equal(JSON.parse(rows[0].raw).message, 'poison');
    assert.equal(rows[1].failure_code, 'invalid_raw');
    assert.equal(rows[1].raw, 'invalid');
    const config = { ...base, queueEvents: 2 };
    assert.equal((await send([event('blocked')], config)).status, 503);
    await final.query('ALTER TABLE log_events DROP CONSTRAINT synthetic_failure');
    await replayCommand([project, 'bad'], { INTAKE_DATABASE_URL: intake.options.connectionString });
    assert.equal(await replayIntake(intake, project, 'bad'), false);
    assert.equal((await drain()).processed, 1);
    await intake.query("UPDATE log_intake_receipts SET prune_at=now()-interval '31 days'");
    assert.equal(await pruneIntakeReceipts(intake, 30, final), 0);
    assert.equal((await send([event('ok1')])).inserted, 0);
    await final.query('DELETE FROM log_events');
    await intake.query("UPDATE log_intake_receipts SET prune_at=now()-interval '31 days'");
    assert.equal(await pruneIntakeReceipts(intake, 30, final), 3);
    assert.equal(
      (await intake.query("SELECT raw FROM log_intake_quarantine WHERE event_id='malformed'")).rows[0].raw,
      'invalid',
    );
  },
);

test(
  'workers jointly obey count and byte batch limits, preserve independent projects and drain on timers',
  options,
  async (t) => {
    const { intake, final, send, project, token } = await fixture(t);
    const body = [event('a', 'a'.repeat(35000)), event('b', 'b'.repeat(35000)), event('c'), event('d')];
    await send(body);
    const config = { ...base, workerBatchEvents: 3 };
    const [a, b] = await Promise.all([drainIntake(intake, final, config), drainIntake(intake, final, config)]);
    assert.ok(a.claimed <= 3 && b.claimed <= 3 && a.bytes <= 65536 && b.bytes <= 65536);
    const worker = startIntakeWorker(intake, final, config);
    try {
      worker.wake();
      const deadline = Date.now() + 3000;
      while ((await intakeStats(intake)).pending && Date.now() < deadline) await delay(15);
      assert.equal((await intakeStats(intake)).processed, 4);
    } finally {
      await worker.close();
    }
    const replay = await receive(intake, token, project, { events: [event('a')] }, base);
    assert.equal(replay.inserted, 0);
  },
);

test(
  'atomic overflow leaves every new ID retryable when queue slots or remaining bytes cannot fit the batch',
  options,
  async (t) => {
    const { intake, send } = await fixture(t);
    const first = await send([event('seen')]);
    const item = event('aaa');
    const bytes = Buffer.byteLength(JSON.stringify(item));
    for (const config of [{ queueEvents: 2 }, { queueBytes: first.bytes + bytes }]) {
      const r = await send([event('seen'), item, event('bbb'), { ...event('invalid'), level: null }], {
        ...base,
        ...config,
        queueOverflow: 'retry-batch',
      });
      assert.equal(r.status, 503);
      assert.equal(r.inserted, 0);
      assert.deepEqual(r.body, {
        acceptedEventIds: ['seen'],
        retryableEventIds: ['aaa', 'bbb'],
        rejectedEventIds: ['invalid'],
        retryAfterMs: 1000,
      });
      assert.equal((await intakeStats(intake)).pending, 1);
    }
    assert.equal((await send([item], { ...base, queueOverflow: 'retry-batch' })).status, 202);
  },
);

test('independent projects racing for the last slots cannot exceed count or byte capacity', options, async (t) => {
  const { intake } = await fixture(t);
  const payload = event('shared'),
    bytes = Buffer.byteLength(JSON.stringify(payload));
  const projects = Array.from({ length: 8 }, () => ({
    project: randomUUID(),
    key: randomUUID(),
    token: 'llpk_' + randomBytes(32).toString('base64url'),
  }));
  for (const p of projects)
    await intake.query('INSERT INTO log_intake_keys(key_id,project_id,secret_digest) VALUES($1,$2,$3)', [
      p.key,
      p.project,
      digest(p.token),
    ]);
  const config = { ...base, queueEvents: 4, queueBytes: bytes * 3 };
  const send = (p) => receive(intake, p.token, p.project, { events: [payload] }, config);
  const results = await Promise.all(projects.map(send));
  assert.equal(results.filter((r) => r.status === 202).length, 3);
  assert.equal(results.filter((r) => r.status === 503).length, 5);
  const accepted = projects.filter((_, i) => results[i].status === 202);
  for (const p of accepted) assert.equal((await send(p)).inserted, 0);
  const stats = await intakeStats(intake);
  assert.equal(stats.pending, 3);
  assert.equal(stats.bytes, bytes * 3);
  assert.equal((await intake.query('SELECT count(DISTINCT project_id)::int AS n FROM log_intake_queue')).rows[0].n, 3);
});

test('warm intake migration skips DDL and ongoing worker locks', options, async (t) => {
  const { intake } = await fixture(t);
  const blocker = await intake.connect();
  try {
    await blocker.query(
      'BEGIN; SELECT pg_advisory_xact_lock(1819240293, 2); LOCK log_intake_queue IN ACCESS EXCLUSIVE MODE',
    );
    const quick = await Promise.race([migrateIntake(intake).then(() => true), delay(2000, false, { ref: false })]);
    assert.equal(quick, true);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});

test(
  'a full batch signaled during an empty claim wakes without waiting for the next flush interval',
  options,
  async (t) => {
    const { intake, final, send } = await fixture(t);
    const config = { ...base, workerBatchEvents: 1, workerFlushMs: 10000 };
    const empty = Promise.withResolvers(),
      release = Promise.withResolvers();
    let delayEmpty = true;
    const source = {
      async connect() {
        const client = await intake.connect();
        return {
          release: (discard) => client.release(discard),
          async query(...args) {
            const result = await client.query(...args);
            if (delayEmpty && args[0].includes('log_intake_claim') && !result.rowCount) {
              delayEmpty = false;
              empty.resolve();
              await release.promise;
            }
            return result;
          },
        };
      },
    };
    const worker = startIntakeWorker(source, final, config);
    try {
      worker.wake(1);
      await empty.promise;
      await send([event('arrived')]);
      worker.wake(1);
      release.resolve();
      const until = Date.now() + 2000;
      while ((await intakeStats(intake)).processed === 0 && Date.now() < until) await delay(10);
      assert.equal((await intakeStats(intake)).processed, 1);
    } finally {
      release.resolve();
      await worker.close();
    }
  },
);

test('a second worker commits its own batch while the first claim is held open', options, async (t) => {
  const { intake, final, project, key, send } = await fixture(t);
  const config = { ...base, workerBatchEvents: 2 };
  const original = ['a', 'b', 'c', 'd'].map((id, i) => ({
    ...event(id, 'Synthetic event ' + i),
    fields: { position: i },
    tags: { service: 'synthetic', region: i % 2 ? 'east' : 'west' },
  }));
  const admitted = await send(original);
  const claimed = Promise.withResolvers(),
    release = Promise.withResolvers();
  const first = drainIntake(intake, final, config, {
    afterFetch(rows) {
      claimed.resolve(rows.map((r) => r.event_id));
      return release.promise;
    },
  });
  let second, heldBytes;
  try {
    const held = await Promise.race([
      claimed.promise,
      first.then(() => {
        throw Error('First worker completed before holding a claim');
      }),
    ]);
    assert.equal(held.length, 2);
    const remaining = original
      .filter((e) => !held.includes(e.id))
      .map((e) => e.id)
      .sort();
    heldBytes = original
      .filter((e) => held.includes(e.id))
      .reduce((sum, e) => sum + Buffer.byteLength(JSON.stringify(e)), 0);
    second = drainIntake(intake, final, config);
    const progress = await Promise.race([second, delay(4000, null, { ref: false })]);
    assert.equal(progress?.processed, 2, 'Second worker must commit before releasing the first claim');
    const visible = await final.query('SELECT event_id FROM log_events WHERE project_id=$1 ORDER BY event_id', [
      project,
    ]);
    assert.deepEqual(
      visible.rows.map((r) => r.event_id),
      remaining,
    );
    const mid = await intakeStats(intake);
    assert.equal(mid.pending, 2);
    assert.equal(mid.bytes, heldBytes);
    assert.equal(mid.processed, 2);
  } finally {
    release.resolve();
    await Promise.all([first, second]);
  }
  const persisted = await final.query(
    'SELECT event,tags,ingest_key_id FROM log_events WHERE project_id=$1 ORDER BY event_id',
    [project],
  );
  assert.deepEqual(
    persisted.rows,
    original.map((e) => ({ event: e, tags: e.tags, ingest_key_id: key })),
  );
  const tags = await final.query('SELECT tag_key FROM project_tag_keys WHERE project_id=$1 ORDER BY tag_key', [
    project,
  ]);
  assert.deepEqual(
    tags.rows.map((r) => r.tag_key),
    ['region', 'service'],
  );
  const stats = await intakeStats(intake);
  assert.equal(stats.pending, 0);
  assert.equal(stats.bytes, 0);
  assert.equal(stats.quarantined, 0);
  assert.equal(stats.retries, 0);
  assert.equal(stats.batches, 2);
  assert.equal(stats.processed, 4);
  assert.equal(stats.inserted, 4);
  assert.equal(stats.storedBytes, admitted.bytes);
  assert.equal(stats.insertedBytes, admitted.bytes);
  assert.equal(stats.lastBatchEvents, 2);
  assert.equal(stats.lastBatchBytes, heldBytes);
});

test(
  'byte-bounded worker claims never lock beyond workerBatchBytes across 40 near-64KiB events',
  options,
  async (t) => {
    const { intake, final, send } = await fixture(t);
    const largeConfig = {
      ...base,
      queueEvents: 100,
      queueBytes: 8 * 1024 * 1024,
      projectEvents: 100,
      projectBytes: 8 * 1024 * 1024,
      workerBatchEvents: 40,
      workerBatchBytes: 65536,
    };
    const bigPayload = 'x'.repeat(58000);
    for (let i = 0; i < 40; i++) {
      const res = await send([event(`big-${String(i).padStart(2, '0')}`, bigPayload)], largeConfig);
      assert.equal(res.status, 202);
    }
    const firstClaimed = Promise.withResolvers();
    const releaseFirst = Promise.withResolvers();
    const first = drainIntake(intake, final, largeConfig, {
      afterFetch(rows) {
        firstClaimed.resolve(rows.map((r) => r.event_id));
        return releaseFirst.promise;
      },
    });
    let second;
    try {
      const heldIds = await firstClaimed.promise;
      assert.deepEqual(heldIds, ['big-00']);
      // While worker 1 holds big-00 open, worker 2 must immediately claim and commit big-01.
      second = drainIntake(intake, final, largeConfig);
      const secondResult = await Promise.race([second, delay(3000, null, { ref: false })]);
      assert.equal(secondResult?.processed, 1, 'Second worker was blocked by over-locked byte candidates');
      const committed = await final.query('SELECT event_id FROM log_events ORDER BY event_id');
      assert.deepEqual(
        committed.rows.map((r) => r.event_id),
        ['big-01'],
      );
    } finally {
      releaseFirst.resolve();
      await Promise.all([first, second]);
    }
  },
);

test(
  'coalesced cross-project admission deduplicates overlapping requests, enforces per-project quotas, and isolates locked neighbors',
  options,
  async (t) => {
    const { intake, project, token } = await fixture(t);
    const projectB = randomUUID(),
      keyB = randomUUID(),
      tokenB = 'llpk_' + randomBytes(32).toString('base64url'),
      projectC = randomUUID(),
      keyC = randomUUID(),
      tokenC = 'llpk_' + randomBytes(32).toString('base64url'),
      projectD = randomUUID(),
      keyD = randomUUID(),
      tokenD = 'llpk_' + randomBytes(32).toString('base64url'),
      projectE = randomUUID(),
      keyE = randomUUID(),
      tokenE = 'llpk_' + randomBytes(32).toString('base64url');
    await intake.query(
      'INSERT INTO log_intake_keys(key_id,project_id,secret_digest) VALUES($1,$2,$3),($4,$5,$6),($7,$8,$9),($10,$11,$12)',
      [
        keyB,
        projectB,
        digest(tokenB),
        keyC,
        projectC,
        digest(tokenC),
        keyD,
        projectD,
        digest(tokenD),
        keyE,
        projectE,
        digest(tokenE),
      ],
    );
    const config = { ...base, queueEvents: 16, projectEvents: 4 };
    const admit = createIntakeAdmission(intake, config);
    const results = await Promise.all([
      admit(token, project, { events: [event('c1'), event('c2')] }, 512),
      admit(tokenB, projectB, { events: [event('b1'), event('b2')] }, 512),
      admit(tokenC, projectC, { events: [event('p1')] }, 512),
      admit(tokenD, projectD, { events: [event('d1')] }, 512),
      admit(tokenE, projectE, { events: [event('e1')] }, 512),
      admit(token, project, { events: [event('c2'), event('c3'), event('c4')] }, 512),
      admit(token, project, { events: [event('c4'), event('c5')] }, 512),
    ]);
    assert.equal(results[0].status, 202);
    assert.equal(results[1].status, 202);
    assert.equal(results[2].status, 202);
    assert.equal(results[3].status, 202);
    assert.equal(results[4].status, 202);
    assert.equal(results[5].status, 202);
    assert.equal(results[6].status, 429);
    assert.deepEqual(results[6].body.acceptedEventIds, ['c4']);
    assert.deepEqual(results[6].body.retryableEventIds, ['c5']);
    assert.equal((await intakeStats(intake)).pending, 9);

    // Hold a quota row lock on project A and verify same-shard neighbor project E and cross-shard project B commit immediately.
    const blocker = await intake.connect();
    await blocker.query('BEGIN');
    try {
      await blocker.query('SELECT 1 FROM log_intake_quota WHERE project_id = $1 FOR UPDATE', [project]);
      const blockedA = admit(token, project, { events: [event('c6')] }, 256);
      const healthyB = admit(tokenB, projectB, { events: [event('b3')] }, 256);
      const healthyE = admit(tokenE, projectE, { events: [event('e2')] }, 256);
      const fastNeighbors = await Promise.race([Promise.all([healthyB, healthyE]), delay(2000, null, { ref: false })]);
      assert.ok(Array.isArray(fastNeighbors), 'Healthy neighbors were head-of-line blocked by locked project quota');
      assert.equal(fastNeighbors[0].status, 202);
      assert.equal(fastNeighbors[1].status, 202);
      await blocker.query('COMMIT');
      const unblockedA = await blockedA;
      // Project A already reached its 4-event minute quota, so isolated fallback returns 429 cleanly.
      assert.equal(unblockedA.status, 429);
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      blocker.release();
    }
  },
);
