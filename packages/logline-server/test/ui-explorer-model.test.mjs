import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildQuery,
  bucketSeconds,
  canAddColumn,
  narrowSearch,
  parseSearch,
  restoreView,
  searchTerm,
  validAttributeValue,
} from '../src/ui/explorer-model.js';
import { compileQuery } from '../src/explorer-compiler.mjs';

test('browser search combines scope, typed attribute terms and literal message text', () => {
  const query = buildQuery({
    period: '24h',
    project: 'example',
    environment: 'staging',
    severity: 'ERROR',
    search: 'payment failed fields.ms:>=120 tags.region:"us east" fields.ready:false fields.code:"007"',
  });
  assert.deepEqual(query, {
    range: { last: '24h' },
    projectIds: ['example'],
    environments: ['staging'],
    where: {
      and: [
        { field: 'fields.ms', op: 'gte', value: 120 },
        { field: 'tags.region', op: 'eq', value: 'us east' },
        { field: 'fields.ready', op: 'eq', value: false },
        { field: 'fields.code', op: 'eq', value: '007' },
        { field: 'message', op: 'icontains', value: 'payment failed' },
        { field: 'level', op: 'eq', value: 'ERROR' },
      ],
    },
  });
  assert.deepEqual(parseSearch(searchTerm('tags.key', 'a"b\\c')), [{ field: 'tags.key', op: 'eq', value: 'a"b\\c' }]);
  assert.deepEqual(parseSearch('severity:info'), [{ field: 'level', op: 'eq', value: 'LOG' }]);
  assert.deepEqual(parseSearch('https://example.invalid'), [
    { field: 'message', op: 'icontains', value: 'https://example.invalid' },
  ]);
});

test('incomplete or unknown filters never become unfiltered searches', () => {
  for (const term of ['tags.region:"missing end', 'fields.key:', 'fields.key:>=', 'unknown:value', 'tags.a.b:1'])
    assert.throws(() => parseSearch(term));
});

test('boolean comparisons accept equality and inequality while quoted values retain string ordering', () => {
  const where = (search) => buildQuery({ period: '1h', search }).where;
  assert.deepEqual(where('fields.ready:true'), { field: 'fields.ready', op: 'eq', value: true });
  assert.deepEqual(where('fields.ready:!=false'), { field: 'fields.ready', op: 'neq', value: false });
  for (const operator of ['>', '>=', '<', '<=']) {
    assert.throws(() => where('fields.ready:' + operator + 'false'), /Boolean values/);
  }
  assert.deepEqual(where('fields.ready:>"false"'), { field: 'fields.ready', op: 'gt', value: 'false' });
});

test('restoring a saved UI view preserves attribute types, operators and scope', () => {
  const query = buildQuery({
    period: '7d',
    project: 'example',
    environment: 'dev',
    severity: 'WARN',
    search: 'fields.duration:>=35 context.step:"123" "took too long"',
  });
  const settings = restoreView({
    schemaVersion: 1,
    query,
    columns: ['timestamp', 'message'],
    sort: 'asc',
    visualization: { mode: 'groups', groupBy: ['tags.region'], metric: { op: 'count' } },
  });
  assert.deepEqual(buildQuery(settings), query);
  assert.equal(settings.groupField, 'tags.region');
  assert.equal(settings.mode, 'groups');
  assert.equal(settings.sort, 'asc');
});

test('fixed windows round-trip with exact UTC milliseconds and preserve query and presentation settings', () => {
  const range = { start: '2024-11-03T01:59:59.999-04:00', end: '2024-11-03T01:00:00.001-05:00' };
  const utc = { start: '2024-11-03T05:59:59.999Z', end: '2024-11-03T06:00:00.001Z' };
  const settings = { period: range, project: 'example', environment: 'dev', severity: 'WARN', search: 'fields.ms:>5' };
  const query = buildQuery(settings);
  assert.deepEqual(query.range, utc);
  const restored = restoreView({
    schemaVersion: 1,
    query: { ...query, range },
    sort: 'asc',
    columns: ['timestamp', 'fields.ms'],
    visualization: { mode: 'groups', groupBy: ['environment'] },
  });
  assert.deepEqual(restored.period, utc);
  assert.deepEqual(buildQuery(restored), query);
  assert.deepEqual(restored.columns, ['timestamp', 'fields.ms']);
  assert.equal(restored.groupField, 'environment');
  assert.equal(restored.sort, 'asc');
  assert.equal(bucketSeconds(query.range), 1);
  const preset = restoreView({ schemaVersion: 1, query: { ...query, range: { last: '15m' } } });
  assert.equal(preset.period, '15m');
  assert.deepEqual(buildQuery({ ...restored, ...preset }).range, { last: '15m' });
});

test('chart buckets use the exact displayed duration within the server time limits', () => {
  const start = '2024-02-29T12:00:00.123Z';
  const until = (duration) => ({ start, end: new Date(Date.parse(start) + duration).toISOString() });
  assert.equal(bucketSeconds('6h'), 360);
  assert.equal(bucketSeconds({ last: '6h' }), 360);
  assert.equal(bucketSeconds(until(1)), 1);
  assert.equal(bucketSeconds(until(60_000)), 1);
  assert.equal(bucketSeconds(until(60_001)), 2);
  assert.equal(bucketSeconds(until(30 * 86_400_000)), 43_200);
  for (const range of [
    { start },
    { end: start },
    { ...until(1), last: '1h' },
    { start: '2025-02-29T00:00:00Z', end: '2025-03-02T00:00:00Z' },
    { start: '2024-02-29T24:00:00Z', end: '2024-03-02T00:00:00Z' },
    { start: '2024-02-29T12:00:00', end: until(1).end },
    { start: '2024-02-29T12:00:00.0001Z', end: until(1).end },
    until(0),
    until(-1),
    until(30 * 86_400_000 + 1),
  ]) {
    assert.throws(() => buildQuery({ period: range, search: '' }), /valid time range/);
    assert.throws(() => restoreView({ schemaVersion: 1, query: { range } }), /outside the Web UI/);
    assert.throws(() => bucketSeconds(range), /valid time range/);
  }
});

test('definitions beyond the UI capabilities fail closed', () => {
  for (const query of [
    { projectIds: ['one', 'two'] },
    { environments: [''] },
    { where: { or: [{ field: 'level', op: 'neq', value: 'WARN' }] } },
  ]) {
    assert.throws(() => restoreView({ schemaVersion: 1, query }), /outside the Web UI/);
  }
});

test('attribute equality groups round-trip next to text, scalar equality, severity and other chips', () => {
  const attributeFilters = [
    { field: 'fields.value', values: [1, '1', false] },
    { field: 'tags.service', values: ['worker'] },
    { field: 'level', values: ['LOG', 'WARN'] },
  ];
  const settings = { period: '1h', search: 'fields.value:"1" timeout', severity: 'WARN', attributeFilters };
  const query = buildQuery(settings);
  assert.deepEqual(query.where, {
    and: [
      { field: 'fields.value', op: 'eq', value: '1' },
      { field: 'message', op: 'icontains', value: 'timeout' },
      { field: 'level', op: 'eq', value: 'WARN' },
      ...attributeFilters.map(({ field, values }) => ({ or: values.map((value) => ({ field, op: 'eq', value })) })),
    ],
  });
  const restored = restoreView({ schemaVersion: 1, query });
  assert.deepEqual(restored.attributeFilters, attributeFilters);
  assert.equal(restored.severity, 'WARN');
  assert.deepEqual(buildQuery(restored), query);
  const single = { period: '1h', search: '', attributeFilters: [attributeFilters[1]] };
  const only = buildQuery(single).where;
  assert.deepEqual(only, { or: [{ field: 'tags.service', op: 'eq', value: 'worker' }] });
  assert.deepEqual(restoreView({ schemaVersion: 1, query: { where: only } }).attributeFilters, single.attributeFilters);
  const legacy = restoreView({ schemaVersion: 1, query: { where: only.or[0] } });
  assert.deepEqual(legacy.attributeFilters, []);
  assert.deepEqual(parseSearch(legacy.search), only.or);
});

test('attribute groups reject ambiguous shapes, empty selections and invalid typed values', () => {
  const state = { period: '1h', search: '' };
  const group = { field: 'fields.v', values: [1, '1'] };
  for (const attributeFilters of [
    null,
    [null],
    [group, group],
    [{ field: 'tags.name', values: [1] }],
    [{ field: ['fields.v'], values: [1] }],
    [{ ...group, values: [] }],
    [{ ...group, values: [1, 1] }],
    ...[null, {}, [], Infinity, 'x\0y', '界'.repeat(342)].map((bad) => [{ ...group, values: [bad] }]),
  ])
    assert.throws(() => buildQuery({ ...state, attributeFilters }));
  assert.ok(validAttributeValue('fields.v', ''));
  assert.ok(validAttributeValue('fields.v', false));
  assert.equal(validAttributeValue('timestamp', '1'), false);
  const [one, two] = group.values.map((value) => ({ field: group.field, op: 'eq', value }));
  for (const where of [
    null,
    { or: [] },
    { or: [one, one] },
    { or: [one, { ...two, field: 'fields.other' }] },
    { or: [one, { ...two, op: 'neq' }] },
    { or: [one, { and: [two] }] },
    { or: [one], not: two },
    { and: [{ or: [one] }, { or: [two] }] },
  ])
    assert.throws(() => restoreView({ schemaVersion: 1, query: { where } }), /outside the Web UI/);
});

test('chips enforce the API arm and node budgets before applying, saving or narrowing a query', () => {
  const values = Array.from({ length: 16 }, (_, i) => i);
  const attributeFilters = ['fields.a', 'fields.b'].map((field) => ({ field, values }));
  const state = { period: '1h', search: Array(5).fill('tags.ok:yes').join(' '), attributeFilters };
  const forty = buildQuery(state);
  assert.doesNotThrow(() => compileQuery(forty, []));
  assert.deepEqual(buildQuery(restoreView({ schemaVersion: 1, query: forty })), forty);
  const overBudget = { and: [...forty.where.and, { field: 'fields.extra', op: 'eq', value: 1 }] };
  assert.throws(() => compileQuery({ where: overBudget }, []), /budget/);
  assert.throws(() => restoreView({ schemaVersion: 1, query: { where: overBudget } }), /outside the Web UI/);
  assert.throws(() => buildQuery({ ...state, search: state.search + ' fields.extra:1' }), /40 filter nodes/);
  assert.equal(narrowSearch(state, 'fields.a', 1), undefined);
  assert.equal(narrowSearch(state, 'tags.ok', 'yes'), state.search);
  const tooManyValues = [{ field: 'fields.a', values: [...values, 16] }];
  assert.throws(() => buildQuery({ ...state, attributeFilters: tooManyValues }), /1 to 16 values/);
  const budget = Array.from({ length: 16 }, (_, i) => ({ field: 'fields.k' + i, values: [false] }));
  const atLimit = { ...state, search: '', attributeFilters: budget };
  assert.doesNotThrow(() => compileQuery(buildQuery(atLimit), []));
  assert.equal(narrowSearch(atLimit, 'fields.k0', false), '');
  assert.throws(() => buildQuery({ ...atLimit, severity: 'LOG' }), /at most 16/);
  const narrower = { ...state, search: '' };
  assert.equal(narrowSearch(narrower, 'fields.a', 2), 'fields.a:2');
  assert.equal(buildQuery({ ...narrower, search: 'fields.a:2' }).where.and.length, 3);
});

test('attribute drilldowns preserve value type and reject impossible or over-budget filters', () => {
  const state = { period: '1h', severity: 'WARN', search: 'timeout' };
  assert.equal(narrowSearch(state, 'fields.code', '007'), 'timeout fields.code:"007"');
  assert.equal(narrowSearch(state, 'fields.code', 7), 'timeout fields.code:7');
  assert.equal(narrowSearch(state, 'fields.active', false), 'timeout fields.active:false');
  assert.equal(narrowSearch(state, 'level', 'WARN'), 'timeout');
  for (const value of [null, {}, [], Infinity, '界'.repeat(342), 'x\0y'])
    assert.equal(narrowSearch(state, 'fields.code', value), undefined);
  assert.equal(narrowSearch(state, 'tags.code', 7), undefined);
  assert.equal(narrowSearch(state, 'timestamp', '7'), undefined);
  state.search = Array.from({ length: 15 }, (_, i) => 'fields.n' + i + ':1').join(' ');
  assert.equal(buildQuery(state).where.and.length, 16);
  assert.equal(narrowSearch(state, 'fields.extra', 2), undefined);
  assert.equal(narrowSearch(state, 'fields.n0', 1), state.search);
  assert.throws(() => buildQuery({ ...state, search: state.search + ' fields.extra:2' }), /at most 16/);
});

test('attribute column actions enforce exact, nested and capacity limits', () => {
  assert.ok(canAddColumn(['timestamp', 'message'], 'fields.http.status'));
  assert.equal(canAddColumn(['message'], 'message'), false);
  assert.equal(canAddColumn(['fields.http'], 'fields.http.status'), false);
  assert.equal(canAddColumn(['fields.http.status'], 'fields.http'), false);
  assert.equal(canAddColumn(['timestamp'], 'unknown'), false);
  assert.equal(
    canAddColumn(
      Array.from({ length: 24 }, (_, i) => 'fields.f' + i),
      'message',
    ),
    false,
  );
});
