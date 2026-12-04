import { createServer } from 'node:http';

/** Decide exposure using the receiving socket's role, before credentials or request bodies are examined. */
export function allowsRequest(plane, method, path) {
  if (plane === 'combined') return true;
  if (path === '/api/v1/logs') return plane === 'ingestion' && (method === 'POST' || method === 'OPTIONS');
  return plane === 'management' || (method === 'GET' && (path === '/health' || path === '/ready'));
}

function bind(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/** Each socket has its own fixed role. All sockets dispatch into the same replica and drain together. */
export function createListeners({ port, host, managementPort, managementHost, maxConnections }, dispatch) {
  const makeServer = (plane) => {
    const server = createServer(
      { requestTimeout: 15000, headersTimeout: 10000, keepAliveTimeout: 5000, maxHeaderSize: 16384 },
      (req, res) => dispatch(req, res, plane),
    );
    server.maxConnections = maxConnections;
    return server;
  };
  const split = managementPort !== undefined;
  const server = makeServer(split ? 'ingestion' : 'combined');
  const managementServer = split ? makeServer('management') : undefined;
  const servers = managementServer ? [server, managementServer] : [server];

  return {
    server,
    managementServer,
    async listen() {
      await bind(server, port, host);
      if (managementServer) await bind(managementServer, managementPort, managementHost);
    },
    async close() {
      const force = setTimeout(() => {
        for (const listener of servers) listener.closeAllConnections();
      }, 15000).unref();
      try {
        await Promise.all(
          servers
            .filter((listener) => listener.listening)
            .map((listener) => new Promise((done) => listener.close(done))),
        );
      } finally {
        clearTimeout(force);
      }
    },
  };
}
