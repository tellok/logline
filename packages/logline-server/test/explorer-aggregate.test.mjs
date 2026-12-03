import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { migrate, prune } from '../src/db.mjs';
import { aggregates } from '../src/explorer-query.mjs';

test(
  'severity groups preserve exact signed buckets, JSON tie order and limits',
  {
    skip: !process.env.TEST_DATABASE_URL,
  },
  async () => {
    const db = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await db.connect();
    try {
      const alpha = '00000000-0000-4000-8000-000000000001';
      const beta = '00000000-0000-4000-8000-000000000002';
      const hidden = '00000000-0000-4000-8000-000000000003';
      const scope = { db, ids: [alpha, beta], now: 1001 };
      const range = { start: new Date(-1001).toISOString(), end: new Date(1001).toISOString() };
      const shape = { query: { range }, groupBy: ['level'] };
      const series = { ...shape, intervalSeconds: 1 };
      await db.query('CREATE TEMP TABLE log_events(project_id uuid, timestamp_ms bigint, level text, fields jsonb)');
      await db.query(
        `INSERT INTO pg_temp.log_events VALUES
       ($1,-1002,'LOG','{}'), ($1,-1001,'LOG','{}'), ($1,-1000,'WARN','{"cost":3}'), ($2,-1,'LOG','{}'),
       ($1,0,'DEBUG','{"cost":2}'), ($2,999,'DEBUG','{"cost":5}'), ($2,1000,'WARN','{}'),
       ($1,1001,'TRACE','{}'), ($3,0,'ERROR','{}')`,
        [alpha, beta, hidden],
      );
      const full = await aggregates(scope, series, true);
      assert.deepEqual(full, {
        items: [
          { bucket: -2000, group: ['LOG'], value: 1 },
          { bucket: -1000, group: ['LOG'], value: 1 },
          { bucket: -1000, group: ['WARN'], value: 1 },
          { bucket: 0, group: ['DEBUG'], value: 2 },
          { bucket: 1000, group: ['WARN'], value: 1 },
        ],
        range,
        limited: false,
        sampled: false,
        limitReason: null,
      });
      assert.deepEqual(await aggregates(scope, { ...series, limit: 2 }, true), {
        ...full,
        items: full.items.slice(0, 2),
        limited: true,
        limitReason: 'rows',
      });
      const sums = await aggregates(scope, { ...shape, metric: { op: 'sum', field: 'fields.cost' } }, false);
      assert.deepEqual(sums.items, [
        { group: ['DEBUG'], value: 7 },
        { group: ['WARN'], value: 3 },
        { group: ['LOG'], value: null },
      ]);
    } finally {
      await db.end();
    }
  },
);

test(
  'derived minute rollups match unaligned boundary windows and update atomically on retention pruning',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const root = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const schema = 'rollup_test_' + randomBytes(6).toString('hex');
    const url = new URL(process.env.TEST_DATABASE_URL);
    url.searchParams.set('options', `-csearch_path=${schema}`);
    const db = new pg.Pool({ connectionString: url.href });
    try {
      await root.query(`CREATE SCHEMA ${schema}`);
      await migrate(db);
      const projectId = randomUUID();
      await db.query("INSERT INTO projects(project_id,slug,display_name) VALUES($1,'rollup','Rollup')", [projectId]);
      const base = 1760000040000; // 40s into minute 0 (unaligned!)
      const rows = [
        [base - 5000, 'ERROR', 'before-window'],
        [base, 'ERROR', 'left-partial-included'],
        [base + 30000, 'ERROR', 'full-minute-1-a'],
        [base + 45000, 'LOG', 'full-minute-1-b'],
        [base + 90000, 'ERROR', 'full-minute-2'],
        [base + 150000, 'ERROR', 'right-partial-included'],
        [base + 160000, 'ERROR', 'at-end-excluded'],
      ];
      for (const [i, [ts, level, msg]] of rows.entries()) {
        await db.query(
          `INSERT INTO log_events(project_id,event_id,level,timestamp_ms,message,fields,context,event,received_at)
           VALUES ($1,$2,$3,$4,$5,'{}','{}','{}',CASE WHEN $2='e2' THEN now()-interval '35 days' ELSE now() END)`,
          [projectId, `e${i}`, level, ts, msg],
        );
      }
      const scope = { db, ids: [projectId], now: base + 160000 };
      const range = { start: new Date(base).toISOString(), end: new Date(base + 160000).toISOString() };
      const total = await aggregates(scope, { query: { range } }, false);
      assert.deepEqual(total.items, [{ group: [], value: 5 }]);
      const byLevel = await aggregates(scope, { query: { range }, groupBy: ['level'] }, false);
      assert.deepEqual(byLevel.items, [
        { group: ['ERROR'], value: 4 },
        { group: ['LOG'], value: 1 },
      ]);
      const errSeries = await aggregates(
        scope,
        {
          query: { range, where: { field: 'level', op: 'eq', value: 'ERROR' } },
          groupBy: ['level'],
          intervalSeconds: 60,
        },
        true,
      );
      assert.equal(
        errSeries.items.reduce((sum, it) => sum + it.value, 0),
        4,
      );
      // Prune the 35-day-old row ('e2', ERROR in full-minute-1) and verify rollup decrements immediately.
      assert.equal(await prune(db, 30), 1);
      const afterPrune = await aggregates(scope, { query: { range }, groupBy: ['level'] }, false);
      assert.deepEqual(afterPrune.items, [
        { group: ['ERROR'], value: 3 },
        { group: ['LOG'], value: 1 },
      ]);
    } finally {
      await db.end();
      await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await root.end();
    }
  },
);
