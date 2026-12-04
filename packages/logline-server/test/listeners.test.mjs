import { waitFor } from './wait-for.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import test from 'node:test';
import pg from 'pg';
import { configuration, startServer } from '../src/server.mjs';

const loopback = '127.0.0.1';
const admin = randomBytes(32).toString('hex');
const origin = 'https://app.example.org';
const logs = '/api/v1/logs';
const projects = '/api/v1/admin/projects';
const explorer = '/api/v1/explorer';
const preflight = {
  origin,
  'access-control-request-method': 'POST',
  'access-control-request-headers': 'authorization,content-type',
};

test('listener configuration preserves defaults and rejects ambiguous or invalid split settings', () => {
  const env = { DATABASE_URL: 'postgresql://localhost/example', LOGLINE_ADMIN_TOKEN: admin };
  const config = configuration(env);
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.port, 4318);
  assert.equal(config.managementPort, undefined);
  const split = configuration({ ...env, HOST: loopback, MANAGEMENT_HOST: '::1', MANAGEMENT_PORT: '4319' });
  assert.equal(split.host, loopback);
  assert.equal(split.managementHost, '::1');
  assert.equal(split.managementPort, 4319);
  for (const port of ['0', '1', '65535']) assert.doesNotThrow(() => configuration({ ...env, MANAGEMENT_PORT: port }));
  for (const [settings, error] of [
    [{ MANAGEMENT_HOST: loopback }, /MANAGEMENT/],
    [{ HOST: ' ' }, /HOST/],
    [{ HOST: '' }, /HOST/],
    [{ MANAGEMENT_PORT: '0', MANAGEMENT_HOST: ' ' }, /MANAGEMENT_HOST/],
    [{ MANAGEMENT_PORT: '0', MANAGEMENT_HOST: '' }, /MANAGEMENT_HOST/],
  ]) {
    assert.throws(() => configuration({ ...env, ...settings }), error);
  }
  for (const port of ['', ' ', 'x', '1.5', '-1', '65536'])
    assert.throws(() => configuration({ ...env, MANAGEMENT_PORT: port }), /MANAGEMENT_PORT/);
});

/** Send a request without following UI redirects. Request diagnostics never include credentials. */
async function request(base, method, path, status, { token, body, headers = {} } = {}) {
  const response = await fetch(base + path, {
    method,
    redirect: 'manual',
    headers: {
      connection: 'close',
      ...(token && { authorization: `Bearer ${token}` }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal(response.status, status, `${method} ${path} returned ${response.status}`);
  return response;
}

/** Reserve a real TCP port. Rebinding a released address verifies that shutdown has finished. */
async function bind(port, host = loopback) {
  const socket = createServer();
  const listening = once(socket, 'listening');
  socket.listen(port, host);
  await listening;
  return socket;
}

const closeSocket = (socket) => new Promise((resolve) => socket.close(resolve));

/** Flush headers to admit a real POST, then let the caller complete its body after shutdown starts. */
async function holdPost(listener, url, token, body, expectedStatus) {
  const payload = JSON.stringify(body);
  const admitted = once(listener, 'request');
  const req = httpRequest(url, {
    method: 'POST',
    headers: {
      connection: 'close',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    },
  });
  const response = once(req, 'response');
  req.flushHeaders();
  await admitted;
  return async () => {
    req.end(payload);
    const [res] = await response;
    assert.equal(res.statusCode, expectedStatus);
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };
}

test(
  'migrate a reporting URL between combined and isolated listeners',
  { skip: !process.env.TEST_DATABASE_URL },
  async (t) => {
    const db = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const schema = 'test_listeners_' + randomBytes(8).toString('hex');
    const url = new URL(process.env.TEST_DATABASE_URL);
    url.searchParams.set('options', `-csearch_path=${schema}`);
    const env = {
      DATABASE_URL: url.href,
      LOGLINE_ADMIN_TOKEN: admin,
      LOGLINE_INGEST_ORIGINS: origin,
      HOST: loopback,
      PORT: '0',
    };
    let app;
    t.after(async () => {
      try {
        await app?.close();
      } finally {
        try {
          await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        } finally {
          await db.end();
        }
      }
    });
    await db.query(`CREATE SCHEMA ${schema}`);
    app = await startServer({ env });
    assert.equal(app.managementServer, undefined);
    const port = app.server.address().port;
    const reporting = `http://${loopback}:${port}`;
    const create = async (path, body) => (await request(reporting, 'POST', path, 201, { token: admin, body })).json();
    const { projectId } = await create(projects, { slug: 'split-fixture', displayName: 'Listener fixture' });
    const { key } = await create(`${projects}/${projectId}/keys`, { name: 'Fixture writer' });
    const { userId } = await create('/api/v1/admin/users', { displayName: 'Fixture reader' });
    const { secret: pat } = await create(`/api/v1/admin/users/${userId}/tokens`, { scopes: ['logs:read'] });
    const batch = (id) => ({
      projectId,
      events: [{ id, timestamp: Date.now() - 1000, level: 'LOG', message: 'Fixture event' }],
    });
    const accepted = async (id) => {
      const res = await request(reporting, 'POST', logs, 202, { token: key, body: batch(id), headers: { origin } });
      assert.equal(res.headers.get('access-control-allow-origin'), origin);
      assert.deepEqual((await res.json()).acceptedEventIds, [id]);
    };
    await accepted('combined-event');
    await request(reporting, 'GET', '/ui/', 200);
    await request(reporting, 'GET', '/metrics', 200, { token: admin });
    await app.close();

    const split = { ...env, PORT: String(port), MANAGEMENT_PORT: '0' };
    app = await startServer({ env: split });
    assert.equal(app.server.address().port, port);
    assert.equal(app.managementServer.address().address, loopback);
    const managementPort = app.managementServer.address().port;
    assert.notEqual(managementPort, port);
    const management = `http://${loopback}:${managementPort}`;
    await t.test('both addresses expose the unauthenticated process and database probes', async () => {
      for (const base of [reporting, management]) {
        assert.deepEqual(await (await request(base, 'GET', '/health', 200)).json(), { status: 'ok' });
        assert.deepEqual(await (await request(base, 'GET', '/ready', 200)).json(), { status: 'ready' });
      }
    });
    await t.test('the reporting listener keeps browser and project authentication semantics', async () => {
      const allowed = await request(reporting, 'OPTIONS', logs, 204, { headers: preflight });
      assert.equal(allowed.headers.get('access-control-allow-origin'), origin);
      assert.equal(allowed.headers.get('access-control-allow-methods'), 'POST');
      assert.match(allowed.headers.get('access-control-allow-headers'), /authorization/i);
      assert.equal(allowed.headers.get('access-control-allow-credentials'), null);
      await request(reporting, 'OPTIONS', logs, 403, {
        headers: { ...preflight, origin: 'https://other.example.org' },
      });
      for (const token of [undefined, admin, pat]) {
        const denied = await request(reporting, 'POST', logs, 401, {
          token,
          body: batch('denied'),
          headers: { origin },
        });
        assert.equal(denied.headers.get('access-control-allow-origin'), origin);
      }
      await accepted('split-event');
    });
    await t.test('only the standard upload path, bearer and envelope can write events', async () => {
      const retiredPath = '/api/v1/client-logs';
      const legacyHeaders = { 'x-logline-client-key': 'llck_' + randomBytes(32).toString('base64url') };
      const legacyBatch = {
        environment: 'dev',
        events: [{ id: 'fixture-old-1', name: 'app_launch', operation: 'app', timestamp: Date.now() }],
      };
      await request(reporting, 'POST', retiredPath, 404, { headers: legacyHeaders, body: legacyBatch });
      await request(reporting, 'POST', retiredPath, 404, { token: key, body: batch('wrong-path') });
      await request(reporting, 'OPTIONS', retiredPath, 404, { headers: preflight });
      await request(reporting, 'POST', logs, 401, { headers: legacyHeaders, body: batch('wrong-header') });
      await request(reporting, 'POST', logs, 400, { token: key, body: legacyBatch });
    });
    await t.test('only the management listener serves reads, administration, MCP, UI assets and metrics', async () => {
      for (const token of [undefined, key, pat, admin]) {
        for (const [method, path] of [
          ['GET', '/'],
          ['GET', '/ui/'],
          ['HEAD', '/ui/app.js'],
          ['GET', '/metrics'],
          ['GET', projects],
          ['POST', '/mcp'],
          ['GET', `${explorer}/projects`],
          ['POST', `${explorer}/rows`],
          ['OPTIONS', `${explorer}/rows`],
          ['GET', logs],
          ['POST', '/health'],
        ]) {
          const denied = await request(reporting, method, path, 404, { token, headers: preflight });
          assert.equal(denied.headers.get('location'), null);
          assert.equal(denied.headers.get('access-control-allow-origin'), null);
        }
      }
      for (const [method, token] of [
        ['POST', key],
        ['OPTIONS', undefined],
        ['GET', pat],
      ]) {
        const denied = await request(management, method, logs, 404, { token, headers: preflight });
        assert.equal(denied.headers.get('access-control-allow-origin'), null);
      }
      assert.match(await (await request(management, 'GET', '/ui/', 200)).text(), /Log explorer/i);
      await request(management, 'HEAD', '/ui/app.js', 200);
      for (const token of [undefined, key, pat]) {
        await request(management, 'GET', projects, 401, { token });
        await request(management, 'GET', '/metrics', 401, { token });
      }
      await waitFor(
        async () => (await request(management, 'GET', '/metrics', 200, { token: admin })).text(),
        (metrics) => /^logline_inserted_events_total 2$/m.test(metrics),
        'Both durable events should be counted after their worker commits',
      );
      const body = { query: { projectIds: [projectId], range: { last: '1h' } }, columns: ['eventId'] };
      for (const token of [undefined, key, admin]) {
        await request(management, 'POST', `${explorer}/rows`, 401, { token, body });
        await request(management, 'POST', '/mcp', 401, { token });
      }
      await request(management, 'POST', `${explorer}/rows`, 403, { token: pat, body });
      await request(management, 'PUT', `${projects}/${projectId}/members/${userId}`, 204, {
        token: admin,
        body: { permissions: ['logs:read'] },
      });
      const rows = await (await request(management, 'POST', `${explorer}/rows`, 200, { token: pat, body })).json();
      assert.deepEqual(rows.items.map((item) => item.eventId).sort(), ['combined-event', 'split-event']);
      const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
      const discovery = await (await request(management, 'POST', '/mcp', 200, { token: pat, body: rpc })).json();
      assert.ok(discovery.result.tools.length > 0);
    });
    await t.test('shutdown drains an admitted upload and read before releasing both listeners', async () => {
      const upload = await holdPost(app.server, reporting + logs, key, batch('draining-event'), 202);
      const read = await holdPost(
        app.managementServer,
        management + explorer + '/detail',
        pat,
        {
          projectId,
          eventId: 'combined-event',
        },
        200,
      );
      const closing = app.close();
      const [stored, detail] = await Promise.all([upload(), read(), closing]);
      assert.deepEqual(stored.acceptedEventIds, ['draining-event']);
      assert.equal(detail.item.eventId, 'combined-event');
      assert.equal(app.server.listening, false);
      assert.equal(app.managementServer.listening, false);
    });

    await t.test('management binds to IPv6 independently of the IPv4 reporting address', async (t) => {
      try {
        await closeSocket(await bind(0, '::1'));
      } catch (error) {
        if (error.code === 'EAFNOSUPPORT' || error.code === 'EADDRNOTAVAIL') return t.skip('IPv6 loopback unavailable');
        throw error;
      }
      app = await startServer({ env: { ...split, MANAGEMENT_HOST: '::1' } });
      try {
        assert.equal(app.server.address().address, loopback);
        assert.equal(app.managementServer.address().address, '::1');
        const privateBase = `http://[::1]:${app.managementServer.address().port}`;
        await request(privateBase, 'GET', projects, 200, { token: admin });
        await request(reporting, 'GET', projects, 404, { token: admin });
      } finally {
        await app.close();
      }
    });

    await t.test('a failed management bind releases the reporting socket and permits rollback', async () => {
      const occupied = await bind(managementPort);
      try {
        await assert.rejects(
          startServer({ env: { ...split, MANAGEMENT_HOST: loopback, MANAGEMENT_PORT: String(managementPort) } }),
          { code: 'EADDRINUSE' },
        );
        app = await startServer({ env: { ...env, PORT: String(port) } });
        assert.equal(app.managementServer, undefined);
        await accepted('rollback-event');
        await request(reporting, 'GET', projects, 200, { token: admin });
      } finally {
        await closeSocket(occupied);
      }
    });
  },
);
