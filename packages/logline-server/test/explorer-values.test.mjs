import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { digest } from '../src/auth.mjs';
import { migrate } from '../src/db.mjs';
import { handleExplorer } from '../src/explorer.mjs';
import { demoRequest } from '../src/ui/demo.js';

const range = (start, end) => ({ start: new Date(start).toISOString(), end: new Date(end).toISOString() });

test('demo value counts apply the active filters to the most recent project/time sample', async () => {
  const end = Date.now();
  const { items: projects } = await demoRequest('projects');
  const query = { range: range(end - 7 * 86400000, end), projectIds: [projects[0].projectId] };
  const { items: recent } = await demoRequest('rows', { query, limit: 501 });
  assert.equal(recent.length, 501);
  const where = { or: ['DEBUG', 'LOG'].map((value) => ({ field: 'level', op: 'eq', value })) };
  const counts = new Map();
  for (const item of recent.slice(0, 500)) {
    if (!['DEBUG', 'LOG'].includes(item.level) || item.context.environment !== 'production') continue;
    const value = item.fields.statusCode;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  const expected = [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count);
  assert.ok(expected.length > 1);
  assert.deepEqual(
    await demoRequest('values', {
      query: { ...query, where, environments: ['production'] },
      field: 'fields.statusCode',
      limit: 1,
    }),
    { items: expected.slice(0, 1), limited: true, sampled: true, range: query.range },
  );
  assert.deepEqual(
    await demoRequest('values', {
      query: { ...query, where: { field: 'eventId', op: 'eq', value: recent[500].eventId } },
      field: 'level',
    }),
    { items: [], limited: false, sampled: true, range: query.range },
  );
  await assert.rejects(demoRequest('values', { query, field: 'level', limit: 51 }));
});

test(
  'PostgreSQL value discovery bounds sampling, respects grants, and returns only exact typed choices',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const schema = 'test_values_' + randomBytes(8).toString('hex');
    const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const url = new URL(process.env.TEST_DATABASE_URL);
    url.searchParams.set('options', '-csearch_path=' + schema);
    const db = new pg.Pool({ connectionString: url.href });
    const token = 'llpat_' + randomBytes(32).toString('base64url');
    const user = '00000000-0000-4000-8000-000000000010';
    const [alpha, beta, privateId] = [1, 2, 3].map((n) => '00000000-0000-4000-8000-00000000000' + n);
    const post = async (body, credential = token, method = 'POST') => {
      const response = await handleExplorer({
        req: { method },
        url: new URL('http://localhost/api/v1/explorer/values'),
        token: credential,
        db,
        body,
      });
      assert.equal(response.status, 200);
      return response.body;
    };
    try {
      await admin.query('CREATE SCHEMA ' + schema);
      await migrate(db);
      await db.query("INSERT INTO users(user_id,display_name) VALUES ($1,'Synthetic reader')", [user]);
      await db.query("INSERT INTO user_tokens(user_id,secret_digest,scopes) VALUES($1,$2,ARRAY['logs:read'])", [
        user,
        digest(token),
      ]);
      await db.query(
        "INSERT INTO projects(project_id,slug,display_name) SELECT p,'test-'||i,'Sample '||i FROM unnest($1::uuid[]) WITH ORDINALITY AS x(p,i)",
        [[alpha, beta, privateId]],
      );
      await db.query(
        "INSERT INTO direct_grants(user_id,project_id,permissions) SELECT $1,p,ARRAY['logs:read'] FROM unnest($2::uuid[]) p",
        [user, [alpha, beta]],
      );
      await db.query(
        `INSERT INTO log_events(project_id,event_id,timestamp_ms,level,message,fields,context,event)
        SELECT $1,'key-'||lpad(i::text,3,'0'),1100,'LOG','row',jsonb_build_object('n',i),'{"environment":"prod"}','{}' FROM generate_series(0,499) i`,
        [alpha],
      );
      await db.query(
        `INSERT INTO log_events(project_id,event_id,timestamp_ms,level,message,fields,context,event) VALUES
        ($1,'key-000',1100,'WARN','tie','{"n":500}','{"environment":"staging"}','{}'),
        ($2,'hidden',1200,'ERROR','private','{}','{}','{}'),
        ($1,'exclusive-end',2000,'TRACE','outside','{}','{}','{}')`,
        [beta, privateId],
      );
      const query = { range: range(1000, 2000) };
      const level = await post({ query, field: 'level' });
      assert.deepEqual(level, {
        items: [
          { value: 'LOG', count: 499 },
          { value: 'WARN', count: 1 },
        ],
        limited: false,
        sampled: true,
        range: query.range,
      });
      assert.equal((await post({ query: { ...query, projectIds: [alpha] }, field: 'level' })).sampled, false);
      const oldest = { field: 'fields.n', op: 'eq', value: 0 };
      assert.deepEqual(await post({ query: { ...query, where: oldest }, field: 'eventId' }), { ...level, items: [] });
      assert.deepEqual(await post({ query: { ...query, environments: ['staging'] }, field: 'fields.n' }), {
        ...level,
        items: [{ value: 500, count: 1 }],
      });
      const page = await post({ query, field: 'fields.n' });
      assert.equal(page.limited, true);
      assert.deepEqual(
        page.items,
        Array.from({ length: 50 }, (_, i) => ({ value: 500 - i, count: 1 })),
      );
      for (const field of ['bad', 'tags.a.b', '', 42]) await assert.rejects(post({ query, field }), { status: 400 });
      for (const limit of [0, 51, 1.5, null])
        await assert.rejects(post({ query, field: 'level', limit }), { status: 400 });
      await assert.rejects(post({ query, field: 'level', prefix: 'x' }), { status: 400 });
      await assert.rejects(post({ query, field: 'level' }, 'invalid'), { status: 401 });
      await assert.rejects(post({ query, field: 'level' }, token, 'GET'), { status: 405 });
      await assert.rejects(post({ query: { ...query, projectIds: [alpha, privateId] }, field: 'level' }), {
        status: 403,
      });

      const longest = 'é'.repeat(512);
      const raw = [
        'null',
        '[]',
        '{}',
        'false',
        '"1"',
        '1',
        'true',
        '"1"',
        'true',
        '1',
        JSON.stringify(longest),
        JSON.stringify(longest + 'é'),
        '1e23',
        '5e-324',
        '1.7976931348623157e308',
        '9007199254740993',
        '1e1000',
        '1e-1000',
        '99999999999999990000000',
      ];
      await db.query(
        `INSERT INTO log_events(project_id,event_id,timestamp_ms,level,message,fields,context,tags,event)
        SELECT $1,'edge-'||i,2100+i,'LOG','value',jsonb_build_object('v',val::jsonb),
          jsonb_build_object('userId',val::jsonb),jsonb_build_object('legacy',val::jsonb),'{}'
        FROM unnest($2::text[]) WITH ORDINALITY AS x(val,i)`,
        [alpha, raw],
      );
      const edgeQuery = { range: range(2100, 2200) };
      const edges = await post({ query: edgeQuery, field: 'fields.v' });
      for (const field of ['userId', 'tags.legacy']) {
        assert.deepEqual((await post({ query: edgeQuery, field })).items, [
          { value: '1', count: 2 },
          { value: longest, count: 1 },
        ]);
      }
      assert.deepEqual(edges, {
        items: [
          { value: 1, count: 2 },
          { value: true, count: 2 },
          { value: '1', count: 2 },
          ...[Number.MAX_VALUE, Number.MIN_VALUE, 1e23, longest, false].map((value) => ({ value, count: 1 })),
        ],
        limited: false,
        sampled: false,
        range: edgeQuery.range,
      });
      for (const { value, count } of edges.items) {
        const subset = await post({
          query: { ...edgeQuery, where: { field: 'fields.v', op: 'eq', value } },
          field: 'fields.v',
        });
        assert.deepEqual(subset.items, [{ value, count }]);
      }
      await db.query('DELETE FROM direct_grants WHERE user_id=$1', [user]);
      assert.deepEqual(await post({ query, field: 'level' }), { ...level, items: [], sampled: false });
      await assert.rejects(post({ query: { ...query, projectIds: [alpha] }, field: 'level' }), { status: 403 });
    } finally {
      await db.end();
      try {
        await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      } finally {
        await admin.end();
      }
    }
  },
);
