import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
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
