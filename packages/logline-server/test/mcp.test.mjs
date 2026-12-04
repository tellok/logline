import { waitFor } from './wait-for.mjs';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Pool } from 'pg';
import { handleMcp } from '../src/mcp.mjs';

const version = '2025-06-18';
const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: version, clientInfo: { name: 'synthetic-client', version: '1' }, capabilities: {} },
};
const rpc = (method, params = {}) => ({ jsonrpc: '2.0', id: 2, method, params });
const call = (name, args = {}) => rpc('tools/call', { name: `logline_server_${name}`, arguments: args });
const modernVersion = '2026-07-28';
function modernRequest(method, params = {}, protocolVersion = modernVersion) {
  const headers = { 'MCP-Protocol-Version': protocolVersion, 'Mcp-Method': method };
  if (method === 'resources/read') headers['Mcp-Name'] = params.uri;
  if (method === 'tools/call') headers['Mcp-Name'] = params.name;
  return {
    headers,
    body: rpc(method, {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': protocolVersion,
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    }),
  };
}

test('MCP protocol negotiation, read-only inventory, notifications and invalid messages', async () => {
  const db = { query: async () => ({ rows: [{ userId: 'synthetic', allowed: true }] }) };
  const token = `llpat_${randomBytes(32).toString('base64url')}`;
  async function dispatch(body, headers = {}, auth = token) {
    let response;
    assert.equal(
      await handleMcp({
        db,
        url: new URL('http://localhost/mcp'),
        token: auth,
        req: { method: 'POST', headers },
        body,
        send: (status, value) => {
          response = { status, value };
        },
      }),
      true,
    );
    return response;
  }
  const initialized = (await dispatch(initialize)).value.result;
  assert.equal(initialized.protocolVersion, version);
  assert.match(initialized.instructions, /logline_server_get_skill_guide/);
  const listing = (await dispatch(rpc('tools/list'))).value.result.tools;
  assert.deepEqual(
    listing.map((t) => t.name),
    ['projects', 'selectors', 'fields', 'rows', 'series', 'groups', 'detail', 'context', 'get_skill_guide'].map(
      (name) => `logline_server_${name}`,
    ),
  );
  assert.ok(listing.every((t) => t.annotations.readOnlyHint && t.inputSchema.type === 'object'));
  assert.match(listing.find((t) => t.name === 'logline_server_rows').description, /logline_server_get_skill_guide/);
  const guide = listing.find((t) => t.name === 'logline_server_get_skill_guide');
  assert.deepEqual(guide.inputSchema.properties.skill.enum, ['logline', 'logline-server']);
  assert.deepEqual(await dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' }), {
    status: 202,
    value: undefined,
  });
  assert.equal((await dispatch([initialize])).status, 400);
  assert.equal((await dispatch(rpc('ping'), { 'mcp-protocol-version': 'other' })).status, 400);
  assert.equal((await dispatch(initialize, { origin: 'https://example.invalid' })).status, 403);
  assert.equal((await dispatch(rpc('unknown'))).value.error.code, -32601);
  for (const body of [
    call('delete'),
    rpc('tools/call', { name: 'logline_projects' }),
    call('rows', { token: 'override' }),
    call('detail', { eventId: 'e' }),
    call('context', null),
    call('get_skill_guide', { skill: 'unknown' }),
    call('get_skill_guide', { skill: null }),
    call('get_skill_guide', { file: '../package.json' }),
  ])
    assert.equal((await dispatch(body)).value.error.code, -32602);
  for (const body of [
    initialize,
    rpc('tools/list'),
    call('get_skill_guide'),
    { jsonrpc: '2.0', method: 'notifications/initialized' },
  ])
    await assert.rejects(() => dispatch(body, {}, ''), { status: 401 });
});

test(
  'two stateless MCP replicas use the same live grants, filters and event identities as HTTP Explorer',
  { skip: !process.env.TEST_DATABASE_URL },
  async (t) => {
    const { startServer } = await import('../src/server.mjs');
    const schema = 'mcp_' + randomUUID().replaceAll('-', '');
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await pool.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.TEST_DATABASE_URL);
    url.searchParams.set('options', `-csearch_path=${schema}`);
    const admin = randomBytes(32).toString('base64url');
    const env = {
      ...process.env,
      DATABASE_URL: url.toString(),
      LOGLINE_ADMIN_TOKEN: admin,
      LOGLINE_MCP_ENABLED: 'true',
    };
    const replicas = [];
    t.after(async () => {
      try {
        await Promise.all(replicas.map((x) => x.close()));
        await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      } finally {
        await pool.end();
      }
    });
    for (let n = 0; n < 2; n++) replicas.push(await startServer({ env, port: 0, host: '127.0.0.1' }));
    async function request(
      path,
      { method = 'POST', token = admin, body, headers = {}, replica = 0, status = 200 } = {},
    ) {
      const res = await fetch(`http://127.0.0.1:${replicas[replica].server.address().port}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      assert.equal(res.status, status, `${method} ${path} status`);
      const text = await res.text();
      return text ? JSON.parse(text) : undefined;
    }
    const manage = (path, options) => request('/api/v1/admin/' + path, options);
    const { userId } = await manage('users', { status: 201, body: { displayName: 'Synthetic reader' } });
    const { teamId } = await manage('teams', { status: 201, body: { displayName: 'Synthetic support' } });
    const { projectId } = await manage('projects', {
      status: 201,
      body: { slug: 'test-project', displayName: 'Test project' },
    });
    const { secret: pat, tokenId } = await manage(`users/${userId}/tokens`, {
      status: 201,
      body: { scopes: ['logs:read'] },
    });
    const { key: ingestKey } = await manage(`projects/${projectId}/keys`, {
      status: 201,
      body: { name: 'Synthetic uploader' },
    });
    const mcp = (body, options = {}) => request('/mcp', { token: pat, body, replica: 1, ...options });
    const invoke = async (name, args) => JSON.parse((await mcp(call(name, args))).result.content[0].text);
    const modern = (method, params, options) =>
      request('/mcp', { token: pat, ...modernRequest(method, params), ...options });
    await t.test('discover, verify and read the bundled skills across replicas', async () => {
      const { result: discovery } = await modern('server/discover');
      assert.equal(discovery.resultType, 'complete');
      assert.deepEqual(discovery.supportedVersions, [modernVersion, version]);
      assert.deepEqual(discovery.capabilities.extensions['io.modelcontextprotocol/skills'], {});
      const { result: listing } = await modern('skills/list', {}, { replica: 1 });
      assert.equal(listing.cacheScope, 'private');
      assert.equal(listing.ttlMs, 0);
      assert.equal(listing.nextCursor, undefined);
      assert.deepEqual(
        listing.skills.map((skill) => skill.frontmatter.name),
        ['logline', 'logline-server'],
      );
      assert.deepEqual(
        (await mcp(rpc('resources/list'))).result.resources.map(({ uri }) => uri),
        listing.skills.map(({ uri }) => uri),
      );
      for (const skill of listing.skills) {
        assert.deepEqual((await modern('skills/get', { uri: skill.uri })).result.skill, skill);
        const { result } = await modern('resources/read', { uri: skill.uri }, { replica: 1 });
        const source = await readFile(new URL(`../../../skills/${skill.frontmatter.name}/SKILL.md`, import.meta.url));
        assert.deepEqual(Buffer.from(result.contents[0].text), source);
        const guideArgs = skill.frontmatter.name === 'logline-server' ? {} : { skill: skill.frontmatter.name };
        const legacyGuide = await mcp(call('get_skill_guide', guideArgs), {
          headers: { 'MCP-Protocol-Version': version },
        });
        assert.deepEqual(legacyGuide.result.content, [{ type: 'text', text: source.toString('utf8') }]);
        assert.equal(result.contents[0].mimeType, 'text/markdown');
        assert.deepEqual(skill.resources, [
          {
            uri: skill.uri,
            size: source.length,
            digest: 'sha256:' + createHash('sha256').update(source).digest('hex'),
          },
        ]);
      }
      assert.equal((await modern('skills/list', { cursor: 'unknown' })).error.code, -32602);
      const uri = 'skill://logline/../logline-server/SKILL.md';
      for (const method of ['skills/get', 'resources/read'])
        assert.equal((await modern(method, { uri })).error.code, -32602);
      assert.equal((await modern('skills/list', {}, { status: 401, token: ingestKey })).error.code, 'unauthenticated');
      const requestWithMismatch = modernRequest('skills/list');
      requestWithMismatch.headers['Mcp-Method'] = 'resources/read';
      assert.equal((await request('/mcp', { token: pat, ...requestWithMismatch, status: 400 })).error.code, -32020);
      const unsupported = modernRequest('server/discover', {}, '2099-01-01');
      const unsupportedError = (await request('/mcp', { token: pat, ...unsupported, status: 400 })).error;
      assert.equal(unsupportedError.code, -32022);
      assert.deepEqual(unsupportedError.data.supported, discovery.supportedVersions);
    });
    const query = {
      projectIds: [projectId],
      range: { last: '1h' },
      where: {
        and: [
          { field: 'level', op: 'eq', value: 'ERROR' },
          { field: 'message', op: 'icontains', value: 'timeout' },
        ],
      },
    };
    await mcp(initialize, { token: admin, status: 401 });
    await mcp(rpc('tools/list'), { token: ingestKey, status: 401 });
    assert.deepEqual((await invoke('projects')).items, []);
    await mcp(call('rows', { query }), { status: 403 });
    await manage(`projects/${projectId}/teams/${teamId}`, {
      method: 'PUT',
      status: 204,
      body: { permissions: ['logs:read'] },
    });
    await manage(`teams/${teamId}/members/${userId}`, { method: 'PUT', status: 204 });
    assert.equal((await invoke('projects')).items[0].projectId, projectId);
    const timestamp = Date.now() - 1000;
    const events = ['LOG', 'ERROR'].map((level, i) => ({
      id: 'e' + i,
      timestamp: timestamp + i,
      message: i ? 'Upstream Timeout' : 'Started',
      fields: { latency: 4 + i },
      context: { environment: 'test', traceId: 'synthetic-trace', sessionId: 'synthetic-session' },
      level,
    }));
    await request('/api/v1/logs', { status: 202, token: ingestKey, body: { projectId, events } });
    const absolute = {
      ...query,
      range: { start: new Date(timestamp - 60000).toISOString(), end: new Date(timestamp + 60000).toISOString() },
    };
    const args = { query: absolute, columns: ['eventId', 'message'], limit: 5 };
    const rows = await waitFor(
      () => invoke('rows', args),
      (result) => result.items.length === 1,
      'The matching event should be visible through MCP',
    );
    assert.deepEqual(rows, await request('/api/v1/explorer/rows', { token: pat, body: args }));
    assert.equal(rows.items.length, 1);
    assert.equal(rows.items[0].message, 'Upstream Timeout');
    const modernRows = await modern('tools/call', { name: 'logline_server_rows', arguments: args });
    assert.equal(modernRows.result.resultType, 'complete');
    assert.deepEqual(JSON.parse(modernRows.result.content[0].text), rows);
    const invalidColumns = (
      await mcp(call('rows', { ...args, columns: ['timestamp', 'logger', 'fields', 'invalid\nsynthetic text'] }))
    ).result;
    assert.equal(invalidColumns.isError, true);
    assert.match(invalidColumns.content[0].text, /columns\[1\], columns\[2\], columns\[3\]/);
    assert.match(invalidColumns.content[0].text, /Omit columns to return complete events/);
    assert.doesNotMatch(invalidColumns.content[0].text, /synthetic text/);
    assert.deepEqual((await invoke('selectors', { query })).items, [{ projectId, environment: 'test' }]);
    assert.ok((await invoke('fields', { query })).items.length > 0);
    for (const name of ['series', 'groups'])
      assert.ok(
        (await invoke(name, { query, groupBy: ['environment'], metric: { op: 'count' } })).items.some(
          (row) => row.value === 1,
        ),
      );
    const key = { projectId, eventId: 'e1' };
    assert.equal((await invoke('detail', key)).item.message, 'Upstream Timeout');
    for (const mode of ['trace', 'session', 'nearby'])
      assert.ok((await invoke('context', { ...key, mode })).items.some((row) => row.message === 'Started'));
    assert.equal(
      (await mcp(call('rows', { query: { projectIds: [projectId], range: { last: '300d' } } }))).result.isError,
      true,
    );
    assert.equal((await mcp(call('detail', { projectId, eventId: 'absent' }))).result.isError, true);
    const padded = Array.from({ length: 10 }, (_, i) => ({
      id: `large-${i}`,
      level: 'LOG',
      timestamp,
      message: 'x'.repeat(60000),
      context: { environment: 'synthetic-padding' },
    }));
    await request('/api/v1/logs', { status: 202, token: ingestKey, body: { projectId, events: padded } });
    const filter = { projectIds: [projectId], where: { field: 'environment', op: 'eq', value: 'synthetic-padding' } };
    await waitFor(
      () => invoke('rows', { query: filter, columns: ['eventId'] }),
      (result) => result.items.length === padded.length,
      'All padded fixtures should reach the query store',
    );
    const oversized = (await mcp(call('rows', { query: filter }))).result;
    assert.equal(oversized.isError, true);
    assert.match(oversized.content[0].text, /512 KiB/);
    assert.equal((await invoke('rows', { query: filter, columns: ['eventId'] })).items.length, 10);
    await manage(`teams/${teamId}/members/${userId}`, { method: 'DELETE', status: 204 });
    assert.deepEqual((await invoke('projects')).items, []);
    for (const name of ['rows', 'selectors', 'fields', 'groups', 'series', 'detail', 'context'])
      await mcp(call(name, ['detail', 'context'].includes(name) ? key : { query }), { status: 403 });
    await manage(`users/${userId}/tokens/${tokenId}`, { method: 'DELETE', status: 204 });
    await mcp(rpc('tools/list'), { status: 401 });
    await mcp(call('get_skill_guide'), { status: 401 });
    await modern('skills/list', {}, { status: 401 });
  },
);
