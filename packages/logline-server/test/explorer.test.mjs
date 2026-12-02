import { waitFor } from './wait-for.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { catalogPath, languages } from '../src/ui/languages.js';

// Use the public HTTP API for fixtures as well as assertions. The only privileged DB
// operations are fixture isolation, waiting for worker commits, seeding a legacy record, and delaying a query.
test(
  'Explorer HTTP contracts against PostgreSQL',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 60000 },
  async (t) => {
    const { startServer } = await import('../src/server.mjs');
    const adminToken = randomBytes(32).toString('hex');
    const schema = 'test_explorer_' + randomBytes(8).toString('hex');
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const url = new URL(process.env.TEST_DATABASE_URL);
    url.searchParams.set('options', `-csearch_path=${schema}`);
    let app;
    try {
      await pool.query(`CREATE SCHEMA ${schema}`);
      app = await startServer({
        env: { DATABASE_URL: url.href, LOGLINE_ADMIN_TOKEN: adminToken },
        host: '127.0.0.1',
        port: 0,
      });
      await t.test('the public Web UI serves only bundled assets and preserves Explorer authentication', async () => {
        const base = `http://127.0.0.1:${app.server.address().port}`;
        const page = await fetch(base + '/');
        assert.equal(page.status, 200);
        assert.match(page.headers.get('content-type'), /^text\/html/);
        assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
        assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
        const html = await page.text();
        assert.match(html, /src="(?:\.\/)?app\.js"/);
        assert.equal(await (await fetch(base + '/ui/')).text(), html);
        assert.equal(await (await fetch(base + '/ui/index.html')).text(), html);
        for (const entry of ['/', '/ui']) {
          const redirect = await fetch(base + entry + '?view=example', { redirect: 'manual' });
          assert.equal(redirect.status, 308);
          const external = new URL(redirect.headers.get('location'), base + '/prefix' + entry);
          assert.equal(external.href, base + '/prefix/ui/?view=example');
        }
        for (const [name, type] of [
          ['styles.css', 'text/css; charset=utf-8'],
          ['app.js', 'text/javascript; charset=utf-8'],
          ['preferences.js', 'text/javascript; charset=utf-8'],
          ['static-i18n.js', 'text/javascript; charset=utf-8'],
          ['languages.js', 'text/javascript; charset=utf-8'],
          ...Object.keys(languages)
            .filter((code) => catalogPath(code))
            .map((code) => [catalogPath(code), 'text/javascript; charset=utf-8']),
          ['demo.js', 'text/javascript; charset=utf-8'],
          ['explorer-model.js', 'text/javascript; charset=utf-8'],
          ['explorer-visuals.js', 'text/javascript; charset=utf-8'],
          ['fonts/GitLabSans.woff2', 'font/woff2'],
          ['fonts/LICENSE.txt', 'text/plain; charset=utf-8'],
        ]) {
          const url = base + '/ui/' + name;
          const response = await fetch(url);
          assert.equal(response.status, 200, name);
          assert.equal(response.headers.get('content-type'), type);
          const bytes = await response.arrayBuffer();
          assert.ok(bytes.byteLength > 0);
          const head = await fetch(url, { method: 'HEAD' });
          assert.equal(head.status, 200);
          assert.equal(head.headers.get('content-length'), String(bytes.byteLength));
          assert.equal(await head.text(), '');
        }
        const wrongMethod = await fetch(base + '/ui/', { method: 'POST' });
        assert.equal(wrongMethod.status, 405);
        assert.equal(wrongMethod.headers.get('allow'), 'GET, HEAD');
        assert.equal((await fetch(base + '/ui/server.mjs')).status, 404);
        assert.equal((await fetch(base + '/api/v1/explorer/projects')).status, 401);
        assert.equal((await fetch(base + '/api/v1/admin/projects')).status, 401);
      });
      const call = async (token, method, path, body, expected) => {
        const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1/${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const payload = response.status === 204 ? undefined : await response.json();
        assert.ok(
          expected ? expected === response.status : response.ok,
          `${method} ${path}: ${response.status} ${response.ok ? '' : JSON.stringify(payload)}`,
        );
        return payload;
      };
      const admin = (method, path, body) => call(adminToken, method, 'admin/' + path, body);
      const person = async (name, scopes) => {
        const { userId } = await admin('POST', 'users', { displayName: name });
        const { secret } = await admin('POST', `users/${userId}/tokens`, { scopes });
        return { userId, secret };
      };
      const actor = await person('Synthetic Reader', ['logs:read']);
      const guest = await person('Synthetic Recipient', ['logs:read']);
      const createProject = async (slug) => (await admin('POST', 'projects', { slug, displayName: slug })).projectId;
      const [alpha, beta, hidden] = await Promise.all(['alpha', 'beta', 'hidden'].map(createProject));
      const grant = (id, user, permissions) => admin('PUT', `projects/${id}/members/${user.userId}`, { permissions });
      const keys = new Map();
      for (const id of [alpha, beta, hidden]) {
        const key = await admin('POST', `projects/${id}/keys`, { name: 'Synthetic uploader' });
        keys.set(id, key);
      }
      for (const id of [alpha, beta]) await grant(id, actor, ['logs:read']);
      await grant(alpha, guest, ['logs:read']);
      const http = (method, path, body, status, token = actor.secret) =>
        call(token, method, 'explorer/' + path, body, status);
      const post = (path, body, status) => http('POST', path, body, status);
      const time = Math.floor((Date.now() - 120000) / 60000) * 60000;
      const entry = (id, n, message, extra = {}) => ({
        id,
        timestamp: time,
        level: 'WARN',
        message,
        fields: { duration: n },
        context: { environment: 'sample', traceId: 'trace-1', sessionId: 'session-1' },
        ...extra,
      });
      const upload = async (projectId, events) => {
        const ack = await call(keys.get(projectId).key, 'POST', 'logs', { projectId, events }, 202);
        assert.deepEqual(
          ack.acceptedEventIds,
          events.map((e) => e.id),
        );
        // Fixtures include projects hidden from the Explorer reader and events outside its default time range.
        await waitFor(
          () =>
            pool.query(
              `SELECT COUNT(*)::int AS n FROM ${schema}.log_events WHERE project_id=$1 AND event_id=ANY($2::text[])`,
              [projectId, ack.acceptedEventIds],
            ),
          (result) => result.rows[0].n === events.length,
          'All uploaded fixtures should reach the query store',
        );
      };
      await upload(alpha, [
        entry('a1', 10, 'Timeout ONE'),
        entry('a2', 5, 'timeout TWO', { timestamp: time + 60000 }),
        entry('a3', '100', 'timeout text, not numeric'),
      ]);
      await upload(beta, [entry('b1', 7, 'TIMEOUT three'), entry('b2', 13, 'unrelated')]);
      await upload(hidden, [
        entry('a1', 999, 'inaccessible', { fields: { privateOnly: 999 }, context: { environment: 'hidden' } }),
      ]);
      const all = { projectIds: [alpha, beta], range: { last: '1h' } };
      const query = {
        ...all,
        environments: ['sample'],
        where: {
          and: [
            { field: 'message', op: 'icontains', value: 'timeout' },
            { field: 'fields.duration', op: 'gte', value: 5 },
          ],
        },
      };
      const projected = ['projectId', 'eventId', 'fields.duration'];

      await t.test('discovery, typed searches, tied timestamp pagination and context honor scope', async () => {
        await http('GET', 'projects', undefined, 401, keys.get(alpha).key);
        const projects = await http('GET', 'projects');
        assert.deepEqual(new Set(projects.items.map((p) => p.projectId)), new Set([alpha, beta]));
        const selectors = await post('selectors', {});
        assert.deepEqual(
          selectors.items,
          [alpha, beta].sort().map((projectId) => ({ projectId, environment: 'sample' })),
        );
        const fields = await post('fields', {});
        assert.equal(
          fields.items.some((f) => f.name === 'fields.privateOnly'),
          false,
        );
        assert.ok(!fields.items.some((f) => f.name === 'service'));
        const invalid = await post('rows', { query, columns: ['timestamp', 'logger', 'fields'] }, 400);
        assert.equal(invalid.error.code, 'invalid_query');
        assert.match(invalid.error.message, /columns\[1\], columns\[2\]/);
        const duration = fields.items.find((f) => f.name === 'fields.duration');
        assert.deepEqual(duration.types, ['number', 'string']);
        assert.ok(duration.operators.includes('gte'));
        const shape = { query, columns: projected, sort: 'asc', limit: 1 };
        const page1 = await post('rows', shape);
        assert.equal(page1.limited, true);
        const page2 = await post('rows', { ...shape, cursor: page1.nextCursor });
        const page3 = await post('rows', { ...shape, cursor: page2.nextCursor });
        assert.equal(page3.nextCursor, null);
        const rows = [...page1.items, ...page2.items, ...page3.items];
        assert.deepEqual(new Set(rows.map((r) => r.eventId)), new Set(['a1', 'a2', 'b1']));
        assert.equal(rows.at(-1).eventId, 'a2');
        for (const row of rows) assert.deepEqual(Object.keys(row).sort(), [...projected].sort());
        await post('rows', { ...shape, sort: 'desc', cursor: page1.nextCursor }, 409);
        const singleProject = { ...shape, query: { ...query, projectIds: [alpha] }, sort: 'desc' };
        const latest = await post('rows', singleProject);
        const older = await post('rows', { ...singleProject, cursor: latest.nextCursor });
        assert.deepEqual(
          [...latest.items, ...older.items].map((row) => row.eventId),
          ['a2', 'a1'],
        );
        assert.equal(older.nextCursor, null);
        const narrow = {
          ...query,
          range: { start: new Date(time).toISOString(), end: new Date(time + 60000).toISOString() },
        };
        assert.equal((await post('rows', { query: narrow })).items.length, 2);
        const target = { projectId: alpha, eventId: 'a1' };
        const { item } = await post('detail', target);
        assert.equal(item.message, 'Timeout ONE');
        assert.equal(item.ingestKeyId, keys.get(alpha).keyId);
        const channel = await post('rows', {
          query: { ...all, where: { field: 'ingestKeyId', op: 'eq', value: keys.get(beta).keyId } },
          columns: ['eventId', 'ingestKeyId'],
          sort: 'asc',
        });
        assert.deepEqual(
          channel.items,
          ['b1', 'b2'].map((eventId) => ({ eventId, ingestKeyId: keys.get(beta).keyId })),
        );
        for (const mode of ['trace', 'session', 'nearby']) {
          const context = await post('context', { ...target, mode, limit: 1 });
          assert.equal(context.limited, true);
          assert.equal(context.items[0].projectId, alpha);
          assert.notEqual(context.items[0].eventId, 'a1');
        }
        const empty = await post('rows', { query: { where: { field: 'message', op: 'eq', value: 'no matches' } } });
        assert.deepEqual(empty.items, []);
        assert.equal(empty.limited, false);
        await post('rows', { query: { where: { field: 'message', op: 'regex', value: '(unsafe)+' } } }, 400);
      });

      await t.test('long-window pages, exports and field samples retain global tie order across projects', async () => {
        const [first, second] = [alpha, beta].sort();
        const day = 86400000;
        const end = time - day;
        const start = end - 30 * day;
        const tie = end - day;
        const range = { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
        const scope = { projectIds: [second, first], range };
        const matching = [1, 90, 200, 201];
        const eventId = (n) => 'tie-' + String(n).padStart(3, '0');
        await upload(
          first,
          Array.from({ length: 202 }, (_, n) =>
            entry(eventId(n), n, 'shared timestamp', {
              timestamp: tie,
              fields: {
                matched: matching.includes(n),
                ...(n === 198 && { lastSampled: true }),
                ...(n === 199 && { outsideSample: true }),
              },
            }),
          ),
        );
        function other(id, timestamp, fields = {}) {
          return entry(id, 1, 'selected', { timestamp, fields: { matched: true, ...fields } });
        }
        await upload(second, [
          other('lower-bound', start),
          { ...other('no-environment', start + 1, { matched: false }), context: {} },
          other(eventId(1), tie),
          other('newest', tie + 1, { newestField: 1 }),
          other('upper-bound', end),
        ]);
        await upload(hidden, [other('private', tie + 2, { privateField: 1 })]);

        const fields = await post('fields', { query: scope, limit: 100 });
        const names = new Set(fields.items.map((field) => field.name));
        assert.equal(fields.sampled, true);
        assert.ok(names.has('fields.lastSampled') && names.has('fields.newestField'));
        assert.ok(!names.has('fields.outsideSample') && !names.has('fields.privateField'));

        const selectors = [
          { projectId: first, environment: 'sample' },
          { projectId: second, environment: 'sample' },
          { projectId: second, environment: null },
        ];
        assert.deepEqual((await post('selectors', { query: scope, limit: 10 })).items, selectors);
        assert.deepEqual((await post('selectors', { query: scope, limit: 2, offset: 1 })).items, selectors.slice(1));

        const query = { ...scope, environments: ['sample'], where: { field: 'fields.matched', op: 'eq', value: true } };
        const ascending = [
          { projectId: second, eventId: 'lower-bound' },
          ...matching.map((n) => ({ projectId: first, eventId: eventId(n) })),
          { projectId: second, eventId: eventId(1) },
          { projectId: second, eventId: 'newest' },
        ];
        async function verifyPages(query, ascending, pageSize) {
          for (const sort of ['asc', 'desc']) {
            const columns = ['projectId', 'eventId'];
            const shape = { query, columns, sort };
            const expected = sort === 'asc' ? ascending : [...ascending].reverse();
            const seen = [];
            let cursor;
            do {
              const page = await post('rows', { ...shape, limit: pageSize, cursor });
              assert.deepEqual(page.items, page.identities);
              seen.push(...page.items);
              assert.ok(seen.length <= expected.length);
              cursor = page.nextCursor;
            } while (cursor);
            assert.deepEqual(seen, expected);
            const exported = await post('export', { ...shape, format: 'jsonl', limit: expected.length });
            assert.deepEqual(
              exported.data
                .trimEnd()
                .split('\n')
                .map((line) => JSON.parse(line)),
              expected,
            );
          }
        }
        await verifyPages(query, ascending, 2);
        // With 51 rows per page, the ascending fourth page ends at the final tied key of the first project.
        await verifyPages(
          scope,
          [
            { projectId: second, eventId: 'lower-bound' },
            { projectId: second, eventId: 'no-environment' },
            ...Array.from({ length: 202 }, (_, n) => ({ projectId: first, eventId: eventId(n) })),
            { projectId: second, eventId: eventId(1) },
            { projectId: second, eventId: 'newest' },
          ],
          51,
        );
      });

      await t.test('tags filter, group, project and surface through field discovery', async () => {
        await upload(alpha, [
          entry('tag-1', 1, 'tagged one', { tags: { experiment: 'checkout', tier: 'gold' } }),
          entry('tag-2', 2, 'tagged two', { tags: { experiment: 'checkout', tier: 'free' } }),
          entry('tag-3', 3, 'tagged three', { tags: { experiment: 'search' } }),
        ]);
        const tagged = await post('rows', {
          query: { ...all, where: { field: 'tags.experiment', op: 'eq', value: 'checkout' } },
          columns: ['eventId', 'tags.experiment', 'tags.tier'],
          sort: 'asc',
        });
        assert.deepEqual(tagged.items, [
          { eventId: 'tag-1', 'tags.experiment': 'checkout', 'tags.tier': 'gold' },
          { eventId: 'tag-2', 'tags.experiment': 'checkout', 'tags.tier': 'free' },
        ]);
        // Inequality extracts the value; events missing the key stay excluded.
        const excluded = await post('rows', {
          query: { ...all, where: { field: 'tags.experiment', op: 'neq', value: 'checkout' } },
          columns: ['eventId'],
          sort: 'asc',
        });
        assert.deepEqual(excluded.items, [{ eventId: 'tag-3' }]);
        const grouped = await post('groups', { query: all, groupBy: ['tags.experiment'] });
        // Events without the key group under null, matching fields.* grouping semantics.
        assert.deepEqual(grouped.items, [
          { group: [null], value: 5 },
          { group: ['checkout'], value: 2 },
          { group: ['search'], value: 1 },
        ]);
        const fields = await post('fields', {
          query: { projectIds: [alpha], where: { field: 'message', op: 'eq', value: 'no matching events' } },
        });
        const discovered = fields.items.find((f) => f.name === 'tags.experiment');
        assert.deepEqual(discovered.types, ['string']);
        assert.ok(discovered.operators.includes('eq'));
        // The ingest-time dictionary keeps keys discoverable beyond the metadata sample.
        const { rows: dictionary } = await pool.query(
          `SELECT tag_key FROM ${schema}.project_tag_keys WHERE project_id=$1 ORDER BY tag_key`,
          [alpha],
        );
        assert.deepEqual(
          dictionary.map((r) => r.tag_key),
          ['experiment', 'tier'],
        );
      });

      await t.test('shared filters drive chart buckets, groups, and byte- and row-bounded exports', async () => {
        const spec = { query, groupBy: ['level'], metric: { op: 'sum', field: 'fields.duration' } };
        const groups = await post('groups', spec);
        assert.deepEqual(groups.items, [{ group: ['WARN'], value: 22 }]);
        assert.deepEqual((await post('series', { ...spec, intervalSeconds: 60 })).items, [
          { bucket: time, group: ['WARN'], value: 17 },
          { bucket: time + 60000, group: ['WARN'], value: 5 },
        ]);
        assert.equal(
          (await post('groups', { ...spec, metric: { op: 'avg', field: 'fields.duration' } })).items[0].value,
          22 / 3,
        );
        const defaults = await post('export', { query, format: 'csv', limit: 1 });
        assert.equal(defaults.data.split('\r\n')[0], '"projectId","eventId","timestamp","level","message"');
        const csv = await post('export', {
          query,
          format: 'csv',
          columns: ['eventId', 'message'],
          sort: 'asc',
          limit: 2,
        });
        assert.equal(csv.rowCount, 2);
        assert.equal(csv.limitReason, 'rows');
        assert.match(csv.data, /^"eventId","message"\r?\n/);
        const jsonl = await post('export', { ...spec, mode: 'groups', format: 'jsonl' });
        assert.deepEqual(JSON.parse(jsonl.data), { level: 'WARN', value: 22 });
        const bytes = await post('export', { query, format: 'jsonl', byteLimit: 8 });
        assert.equal(bytes.limitReason, 'bytes');
        assert.equal(bytes.rowCount, 0);
        assert.equal(bytes.byteCount, 0);

        // A v1 event could claim an arbitrary key ID in its raw JSON; no credential was recorded for it.
        const forged = keys.get(alpha).keyId;
        await pool.query(
          `INSERT INTO ${schema}.log_events(project_id,event_id,level,timestamp_ms,message,fields,context,event)
           VALUES ($1,'legacy','LOG',$2,'old','{}','{}',$3::jsonb)`,
          [alpha, time, JSON.stringify({ ingestKeyId: forged, fields: { ingestKeyId: forged } })],
        );
        const legacyQuery = { projectIds: [alpha], where: { field: 'eventId', op: 'eq', value: 'legacy' } };
        const { item } = await post('detail', { projectId: alpha, eventId: 'legacy' });
        assert.equal(item.ingestKeyId, null);
        assert.equal(item.fields.ingestKeyId, forged);
        const raw = await post('export', { query: legacyQuery, format: 'jsonl' });
        assert.equal(JSON.parse(raw.data).ingestKeyId, null);
        const projected = await post('rows', { query: legacyQuery, columns: ['ingestKeyId'] });
        assert.deepEqual(projected.items, [{ ingestKeyId: null }]);
      });

      await t.test('refresh resumes a bounded page and picks up late-arriving events without replay', async () => {
        const shape = {
          // Match only this scenario: an older cluster-wide transaction can hold the
          // initial frontier behind fixtures that were already visible to /rows.
          query: { ...all, where: { field: 'message', op: 'contains', value: 'late ' } },
          limit: 1,
          columns: ['eventId', 'timestamp'],
        };
        const first = await post('refresh', shape);
        assert.equal(first.initialized, true);
        let cursor = first.nextCursor;
        const older = await pool.connect();
        try {
          await older.query('BEGIN');
          await older.query('SELECT pg_current_xact_id()');
          await upload(alpha, [
            entry('late-a', 1, 'late A', { timestamp: time - 90000 }),
            entry('late-b', 1, 'late B', { timestamp: time - 95000 }),
          ]);
          await upload(hidden, [entry('late-private', 1, 'late private')]);
          const pending = await post('refresh', { ...shape, cursor });
          assert.equal(pending.pendingTransactions, true);
          assert.deepEqual(pending.items, []);
          cursor = pending.nextCursor;
        } finally {
          await older.query('ROLLBACK');
          older.release();
        }
        // xmin is cluster-wide: unrelated test schemas may also have open transactions.
        let second = await post('refresh', { ...shape, cursor });
        const deadline = Date.now() + 10000;
        while (!second.items.length && second.pendingTransactions && Date.now() < deadline) {
          await delay(25);
          second = await post('refresh', { ...shape, cursor: second.nextCursor });
        }
        assert.equal(second.limited, true);
        const third = await post('refresh', { ...shape, cursor: second.nextCursor });
        assert.deepEqual(
          new Set([...second.identities, ...third.identities].map((r) => `${r.projectId}/${r.eventId}`)),
          new Set([`${alpha}/late-a`, `${alpha}/late-b`]),
        );
        const fourth = await post('refresh', { ...shape, cursor: third.nextCursor });
        assert.deepEqual(fourth.items, []);
        assert.equal(fourth.limited, false);
      });

      await t.test('saved links are versioned, preserve stable scope on rename and never convey access', async () => {
        const definition = {
          schemaVersion: 1,
          query,
          columns: projected,
          sort: 'asc',
          visualization: { mode: 'series', style: 'line', groupBy: ['level'], intervalSeconds: 60 },
        };
        const saved = await post('views', { name: 'Synthetic chart', visibility: 'link', definition }, 201);
        const path = `views/${saved.item.viewId}`;
        assert.deepEqual((await http('GET', path)).item.definition, definition);
        assert.equal((await http('GET', 'views')).items.length, 1);
        await http('GET', path, undefined, 404, guest.secret);
        await grant(beta, guest, ['logs:read']);
        assert.deepEqual((await http('GET', path, undefined, 200, guest.secret)).item.definition, definition);
        const updated = await http('PATCH', path, { version: saved.item.version, name: 'Renamed chart' });
        assert.equal(updated.item.version, 2);
        await http('PATCH', path, { version: 1, name: 'Stale update' }, 409);
        await admin('PATCH', `projects/${beta}`, { slug: 'renamed_beta', displayName: 'Renamed Beta' });
        assert.deepEqual((await http('GET', path)).item.definition, definition);
        assert.equal((await post('rows', { query })).items.length, 3);
        await admin('DELETE', `projects/${beta}/members/${actor.userId}`);
        const denied = { query: { projectIds: [beta] } };
        for (const action of ['selectors', 'fields', 'rows', 'groups', 'series', 'refresh'])
          await post(action, denied, 403);
        await post('export', { ...denied, format: 'jsonl' }, 403);
        await post('detail', { projectId: beta, eventId: 'b1' }, 403);
        await post('context', { projectId: beta, eventId: 'b1' }, 403);
        assert.deepEqual((await http('GET', 'views')).items, []);
        await http('GET', path, undefined, 404);
        assert.deepEqual(new Set((await post('rows', {})).items.map((r) => r.projectId)), new Set([alpha]));
        await grant(beta, actor, ['logs:read']);
        await http('DELETE', path);
        await http('GET', path, undefined, 404);
      });

      await t.test('query budget exhaustion is retryable, not an empty or truncated result', async () => {
        const lock = await pool.connect();
        try {
          await lock.query('BEGIN');
          await lock.query(`LOCK TABLE ${schema}.log_events IN ACCESS EXCLUSIVE MODE`);
          const failure = await post('rows', { query }, 503);
          assert.match(JSON.stringify(failure), /query_budget/);
        } finally {
          await lock.query('ROLLBACK');
          lock.release();
        }
        assert.equal((await post('rows', { query })).items.length, 3);
      });
    } finally {
      await app?.close();
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await pool.end();
      }
    }
  },
);
