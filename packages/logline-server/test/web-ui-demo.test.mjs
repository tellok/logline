import assert from 'node:assert/strict';
import test from 'node:test';
import { demoRequest } from '../src/ui/demo.js';

test('demo filtering, pagination, counts and export agree on a fixed time window', async () => {
  const { items: projects } = await demoRequest('projects?limit=100');
  const until = Date.now(),
    since = until - 3_600_000;
  const query = {
    projectIds: [projects[0].projectId],
    environments: ['production'],
    range: { start: new Date(since).toISOString(), end: new Date(until).toISOString() },
    where: {
      and: [
        { field: 'level', op: 'eq', value: 'ERROR' },
        { field: 'message', op: 'icontains', value: 'TIMEOUT' },
        { field: 'fields.durationMs', op: 'gt', value: 500 },
      ],
    },
  };
  const columns = ['eventId', 'timestamp', 'tags.service', 'fields.durationMs'];
  const seen = new Set();
  let cursor,
    previous = Infinity;
  do {
    const batch = await demoRequest('rows', { query, columns, limit: 3, cursor });
    for (const [i, item] of batch.items.entries()) {
      assert.equal(item.eventId, batch.identities[i].eventId);
      assert.equal(item['tags.service'], 'edge-gateway');
      assert.ok(item['fields.durationMs'] > 500);
      assert.ok(item.timestamp < previous);
      assert.ok(!seen.has(item.eventId));
      previous = item.timestamp;
      seen.add(item.eventId);
    }
    cursor = batch.nextCursor;
  } while (cursor);
  assert.ok(seen.size > 3);
  for (const endpoint of ['series', 'groups']) {
    const response = await demoRequest(endpoint, { query, groupBy: ['level'], intervalSeconds: 60, limit: 500 });
    assert.equal(
      response.items.reduce((sum, row) => sum + row.value, 0),
      seen.size,
    );
  }
  const full = await demoRequest('export', { query, format: 'jsonl', limit: 1000 });
  assert.equal(full.rowCount, seen.size);
  assert.deepEqual(
    new Set(
      full.data
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).eventId),
    ),
    seen,
  );
  const csv = await demoRequest('export', { query, format: 'csv', columns, limit: 1 });
  assert.equal(csv.limitReason, 'rows');
  assert.ok(csv.data.startsWith('"eventId","timestamp","tags.service","fields.durationMs"\r\n'));
  const small = await demoRequest('export', { query, format: 'jsonl', byteLimit: 2 });
  assert.equal(small.limitReason, 'bytes');
  assert.equal(small.data, '');
});

test('demo details, neighbors and field discovery describe the same synthetic events', async () => {
  const query = { range: { last: '1h' } };
  const { identities } = await demoRequest('rows', { query, limit: 1 });
  const { item } = await demoRequest('detail', identities[0]);
  const { items: fields } = await demoRequest('fields', { query });
  assert.ok(fields.some((field) => field.name === 'tags.service'));
  for (const mode of ['trace', 'session', 'nearby']) {
    const { items } = await demoRequest('context', { ...identities[0], mode });
    for (const neighbor of items) {
      assert.equal(neighbor.projectId, item.projectId);
      assert.notEqual(neighbor.eventId, item.eventId);
      if (mode !== 'nearby') assert.equal(neighbor.context[mode + 'Id'], item.context[mode + 'Id']);
    }
  }
  const definition = { schemaVersion: 1, query, columns: ['timestamp', 'message'], sort: 'desc' };
  const { item: saved } = await demoRequest('views', { name: 'Test view', definition }, { method: 'POST' });
  const reopened = await demoRequest('views/' + saved.viewId);
  assert.deepEqual(reopened.item.definition, definition);
  assert.ok((await demoRequest('views?limit=100')).items.some((view) => view.viewId === saved.viewId));
});
