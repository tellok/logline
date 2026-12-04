import { readFile } from 'node:fs/promises';
import { catalogPath, languages } from './ui/languages.js';

// Keep the browser entry points separate from the server's source files.
const assets = new Map([
  ['/ui/', ['index.html', 'text/html']],
  ['/ui/index.html', ['index.html', 'text/html']],
  ['/ui/styles.css', ['styles.css', 'text/css']],
  ['/ui/app.js', ['app.js', 'text/javascript']],
  ['/ui/preferences.js', ['preferences.js', 'text/javascript']],
  ['/ui/static-i18n.js', ['static-i18n.js', 'text/javascript']],
  ['/ui/languages.js', ['languages.js', 'text/javascript']],
  ['/ui/attribute-search.js', ['attribute-search.js', 'text/javascript']],
  ['/ui/demo.js', ['demo.js', 'text/javascript']],
  ['/ui/explorer-model.js', ['explorer-model.js', 'text/javascript']],
  ['/ui/explorer-visuals.js', ['explorer-visuals.js', 'text/javascript']],
  ['/ui/fonts/GitLabSans.woff2', ['fonts/GitLabSans.woff2', 'font/woff2']],
  ['/ui/fonts/LICENSE.txt', ['fonts/LICENSE.txt', 'text/plain']],
]);
for (const code of Object.keys(languages)) {
  const file = catalogPath(code);
  if (file) assets.set('/ui/' + file, [file, 'text/javascript']);
}
const policy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** Serve a public UI entry point or asset. Only files in the fixed route table can be read. */
export async function serveWebUi(url, method, send) {
  const path = url.pathname;
  const redirect = path === '/' || path === '/ui';
  const asset = assets.get(path);
  if (!asset && !redirect) return send(404, { error: { code: 'not_found', message: 'UI asset not found.' } });
  if (method !== 'GET' && method !== 'HEAD')
    return send(405, { error: { code: 'method_not_allowed', message: 'Use GET or HEAD.' } }, { allow: 'GET, HEAD' });
  // A relative Location retains the deployment path when a reverse proxy strips its prefix.
  if (redirect) return send(308, undefined, { location: 'ui/' + url.search });

  const [filename, type] = asset;
  const bytes = await readFile(new URL('./ui/' + filename, import.meta.url));
  return send(200, method === 'HEAD' ? undefined : bytes, {
    'content-type': type.startsWith('text/') ? type + '; charset=utf-8' : type,
    'content-length': String(bytes.length),
    'content-security-policy': policy,
    'referrer-policy': 'no-referrer',
  });
}
