import { builtins, explorerError, validAttributeValue, validField } from './explorer-model.js';

const minute = 60_000;
const day = 24 * 60 * minute;
const projects = ['Storefront', 'Fulfillment'].map((displayName, index) => ({
  projectId: `00000000-0000-4000-8000-00000000000${index + 1}`,
  slug: displayName.toLowerCase(),
  displayName,
}));
const views = [];
const messages = [
  ['LOG', 'checkout-api', 'Payment authorized for order', 'POST /checkout', 201],
  ['DEBUG', 'edge-gateway', 'Cache hit for product catalog', 'GET /catalog', 200],
  ['LOG', 'jobs-worker', 'Shipping label generated', 'jobs/shipping', 200],
  ['LOG', 'edge-gateway', 'Request completed', 'GET /inventory', 200],
  ['WARN', 'checkout-api', 'Payment provider latency above threshold', 'POST /checkout', 200],
  ['LOG', 'checkout-api', 'Cart updated', 'PATCH /cart', 200],
  ['DEBUG', 'jobs-worker', 'Batch acknowledged by inventory queue', 'jobs/inventory', 200],
  ['ERROR', 'edge-gateway', 'Upstream timeout while fetching inventory', 'GET /inventory', 504],
  ['TRACE', 'checkout-api', 'Started price calculation', 'POST /checkout', 200],
  ['LOG', 'jobs-worker', 'Inventory snapshot committed', 'jobs/inventory', 200],
  ['WARN', 'jobs-worker', 'Delivery retry scheduled after timeout', 'jobs/shipping', 503],
];
let events = [];
let lastMinute;

/** Generate repeatable bursts around wall-clock minutes. Recently active windows have finer-grained events. */
function addMinute(bucket, age) {
  const phase = bucket / minute;
  const wave = 6 + 3 * Math.sin(phase * 0.31) + 2 * Math.sin(phase * 0.9) + 4 * Math.sin(phase / 9) ** 8;
  // Use more frequent arrivals in the most recent hour and fewer events in older demo windows.
  const spacing = age < 60 ? 1 : age < 1440 ? 5 : 60;
  if (phase % spacing !== 0) return;
  const count = Math.ceil(age < 60 ? wave * 2 : wave);
  for (let i = 0; i < count; i++) {
    const timestamp = bucket + Math.floor(((i + 0.3) * minute) / count);
    const key = phase * 29 + i;
    const [level, service, description, route, statusCode] = messages[key % messages.length];
    const project = service === 'jobs-worker' ? projects[1] : projects[0];
    const eventId = `demo-${phase}-${i}`;
    events.push({
      id: eventId,
      eventId,
      timestamp,
      projectId: project.projectId,
      level,
      ingestKeyId: '00000000-0000-4000-8000-000000000003',
      message: `${description} · ${route}`,
      fields: { route, statusCode, durationMs: (key % 89) + (level === 'ERROR' ? 1500 : level === 'WARN' ? 550 : 3) },
      tags: { service, region: ['us-east', 'eu-west', 'us-west'][phase % 3] },
      context: {
        environment: key % 9 === 0 ? 'staging' : 'production',
        release: 'store-2.4.0',
        traceId: `trace-demo-${phase}`,
        sessionId: `session-demo-${Math.floor(phase / 3)}`,
        userId: `shopper-${(phase % 89) + 1}`,
      },
    });
  }
}

// Build data lazily, entirely within this module. Never upload or persist demo data.
function snapshot(now) {
  const current = Math.floor(now / minute) * minute;
  if (lastMinute === undefined || current < lastMinute || current - lastMinute > day) {
    events = [];
    lastMinute = current - 7 * day;
  }
  if (lastMinute < current) {
    events = events.filter((event) => event.timestamp >= current - 7 * day);
    for (let t = lastMinute + minute; t <= current; t += minute) addMinute(t, (current - t) / minute);
    lastMinute = current;
  }
  return events;
}

function fieldValue(event, name) {
  if (builtins.includes(name)) return event[name] ?? event.context[name] ?? null;
  return name
    .split('.')
    .reduce((value, key) => (value != null && Object.hasOwn(value, key) ? value[key] : null), event);
}

function matches(event, term) {
  if (!term) return true;
  if (term.and || term.or) {
    const decisive = Boolean(term.or);
    let result = !decisive;
    for (const child of term.and ?? term.or) {
      const matched = matches(event, child);
      if (matched === decisive) return matched;
      if (matched === null) result = null;
    }
    return result;
  }
  if (term.not) {
    const result = matches(event, term.not);
    return result === null ? null : !result;
  }
  const actual = fieldValue(event, term.field);
  if (actual === null || typeof actual !== typeof term.value)
    return term.field.startsWith('tags.') && term.op === 'eq' && typeof term.value === 'string' ? false : null;
  switch (term.op) {
    case 'contains':
      return actual.includes(term.value);
    case 'icontains':
      return actual.toLowerCase().includes(term.value.toLowerCase());
    case 'eq':
      return actual === term.value;
    case 'neq':
      return actual !== term.value;
    case 'lt':
      return actual < term.value;
    case 'lte':
      return actual <= term.value;
    case 'gt':
      return actual > term.value;
    case 'gte':
      return actual >= term.value;
    default:
      throw explorerError('Unsupported demo search operator.');
  }
}

function queryRange(range = { last: '1h' }, now) {
  if (!range.last) return { start: range.start, end: range.end };
  const [, count, unit] = /^(\d+)([mhd])$/.exec(range.last);
  return {
    start: new Date(now - Number(count) * { m: minute, h: 60 * minute, d: day }[unit]).toISOString(),
    end: new Date(now).toISOString(),
  };
}

function page(items, offset = 0, limit = 50) {
  const limited = offset + limit < items.length;
  return { items: items.slice(offset, offset + limit), limited, nextOffset: limited ? offset + limit : null };
}

function projectRow(event, columns) {
  return columns ? Object.fromEntries(columns.map((name) => [name, fieldValue(event, name)])) : event;
}

function aggregate(rows, body, interval) {
  const counts = new Map();
  for (const event of rows) {
    const group = (body.groupBy ?? []).map((name) => fieldValue(event, name));
    const bucket = interval ? Math.floor(event.timestamp / interval) * interval : undefined;
    const key = JSON.stringify([bucket, group]);
    if (!counts.has(key)) counts.set(key, interval ? { bucket, group, value: 0 } : { group, value: 0 });
    counts.get(key).value++;
  }
  return [...counts.values()].sort(
    (a, b) =>
      (interval ? a.bucket - b.bucket : 0) ||
      b.value - a.value ||
      JSON.stringify(a.group).localeCompare(JSON.stringify(b.group)),
  );
}

function exportFile(rows, body) {
  const { format, byteLimit = 262144, limit = 100 } = body;
  const grouped = body.mode === 'groups';
  const columns =
    body.columns ?? (grouped ? [...body.groupBy, 'value'] : ['projectId', 'eventId', 'timestamp', 'level', 'message']);
  const csv = (value) => {
    let str = value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
    if (typeof value === 'string' && /^(?:\s*[=+@-]|[\t\r\n])/.test(str)) str = "'" + str;
    return '"' + str.replaceAll('"', '""') + '"';
  };
  const records = grouped
    ? aggregate(rows, body).map(({ group, value }) =>
        Object.fromEntries(columns.map((name) => [name, name === 'value' ? value : group[body.groupBy.indexOf(name)]])),
      )
    : rows;
  const encoder = new TextEncoder();
  let data = '',
    byteCount = 0,
    rowCount = 0,
    limitReason = null;
  function append(line) {
    const bytes = encoder.encode(line).length;
    if (bytes + byteCount > byteLimit) {
      limitReason = 'bytes';
      return false;
    }
    data += line;
    byteCount += bytes;
    return true;
  }
  if (format === 'csv') append(columns.map(csv).join(',') + '\r\n');
  for (const event of records) {
    if (limitReason) break;
    if (rowCount >= limit) {
      limitReason = 'rows';
      break;
    }
    const row = grouped ? event : projectRow(event, format === 'csv' ? columns : body.columns);
    if (
      append(format === 'csv' ? columns.map((name) => csv(row[name])).join(',') + '\r\n' : JSON.stringify(row) + '\n')
    )
      rowCount++;
  }
  return { format, data, byteCount, rowCount, limited: Boolean(limitReason), limitReason };
}

function discoverFields(rows) {
  const names = new Map(builtins.map((name) => [name, name === 'timestamp' ? 'number' : 'string']));
  for (const event of rows.slice(0, 200)) {
    for (const parent of ['fields', 'tags', 'context']) {
      for (const [key, value] of Object.entries(event[parent])) names.set(parent + '.' + key, typeof value);
    }
  }
  return [...names].map(([name, type]) => ({
    name,
    types: [type],
    operators: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', ...(name === 'message' ? ['icontains'] : [])],
  }));
}

// Demo timestamps are unique and stored in ascending order. Stop at the extra project/time
// match, even if none of the first 500 events pass the active environment or value filters.
function discoverValues(events, query, field, limit, range) {
  if (typeof field !== 'string' || !validField(field)) throw explorerError('Unknown or invalid field name.');
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw explorerError('Expected a limit between 1 and 50.');
  if (query.projectIds?.some((id) => !projects.some((project) => project.projectId === id)))
    throw explorerError('Project access denied.');
  const start = Date.parse(range.start),
    end = Date.parse(range.end);
  const counts = new Map();
  let seen = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.timestamp < start) break;
    if (event.timestamp >= end || (query.projectIds && !query.projectIds.includes(event.projectId))) continue;
    if (++seen > 500) break;
    if ((query.environments && !query.environments.includes(event.context.environment)) || !matches(event, query.where))
      continue;
    const value = fieldValue(event, field);
    if (!validAttributeValue(field, value)) continue;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  const items = [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count);
  return { items: items.slice(0, limit), sampled: seen > 500, limited: items.length > limit, range };
}

/** Answer Explorer requests with synthetic records and tab-local saved views. Takes the endpoint suffix, JSON body and optional request method. */
export async function demoRequest(path, body, options = {}) {
  const url = new URL(path.replace(/^\/+/, ''), 'https://demo.invalid/');
  const [action, viewId] = url.pathname.slice(1).split('/');
  const { offset = Number(url.searchParams.get('offset') || 0), limit = Number(url.searchParams.get('limit') || 50) } =
    body ?? {};
  if (action === 'projects') return page(projects, offset, limit);
  if (action === 'views') {
    if ((options.method ?? (body?.definition ? 'POST' : 'GET')) === 'POST') {
      const item = {
        ...structuredClone(body),
        viewId: `00000000-0000-4000-9000-${String(views.length + 1).padStart(12, '0')}`,
        version: 1,
        visibility: 'private',
      };
      views.push(item);
      return { item };
    }
    if (!viewId) return page(views, offset, limit);
    const item = views.find((v) => v.viewId === viewId);
    if (!item) throw explorerError('Demo view not found.');
    return { item };
  }
  const now = Date.now();
  const all = snapshot(now);
  if (action === 'detail' || action === 'context') {
    const item = all.find((r) => r.projectId === body.projectId && r.eventId === body.eventId && r.timestamp < now);
    if (!item) throw explorerError('Demo event not found.');
    if (action === 'detail') return { item };
    const { mode = 'nearby' } = body;
    const radius = mode === 'nearby' ? 5 * minute : day;
    const key = mode === 'trace' ? 'traceId' : 'sessionId';
    const nearby = all.filter(
      (r) =>
        r.projectId === item.projectId &&
        r !== item &&
        r.timestamp < now &&
        Math.abs(r.timestamp - item.timestamp) <= radius &&
        (mode === 'nearby' || r.context[key] === item.context[key]),
    );
    nearby.sort(
      (a, b) =>
        Math.abs(a.timestamp - item.timestamp) - Math.abs(b.timestamp - item.timestamp) || a.timestamp - b.timestamp,
    );
    return { items: nearby.slice(0, limit), limited: nearby.length > limit };
  }

  // Freeze the row window at the first page, even while the live demo clock advances.
  const { query = {}, cursor, sort = 'desc' } = body;
  const [windowEnd, rowOffset = 0] = cursor ? cursor.split(':').map(Number) : [now];
  const range = queryRange(query.range, windowEnd);
  if (action === 'values') return discoverValues(all, query, body.field, limit, range);
  const start = Date.parse(range.start),
    end = Date.parse(range.end);
  const rows = all.filter(
    (event) =>
      event.timestamp >= start &&
      event.timestamp < end &&
      (!query.projectIds || query.projectIds.includes(event.projectId)) &&
      (!query.environments || query.environments.includes(event.context.environment)) &&
      matches(event, query.where),
  );
  if (sort === 'desc') rows.reverse();
  switch (action) {
    case 'rows': {
      const batch = page(rows, rowOffset, limit);
      return {
        items: batch.items.map((event) => projectRow(event, body.columns)),
        identities: batch.items.map(({ projectId, eventId }) => ({ projectId, eventId })),
        range,
        limited: batch.limited,
        nextCursor: batch.limited ? `${windowEnd}:${batch.nextOffset}` : null,
      };
    }
    case 'series':
    case 'groups': {
      const interval =
        action === 'series'
          ? (body.intervalSeconds ?? Math.max(1, Math.ceil((end - start) / minute))) * 1000
          : undefined;
      const groups = aggregate(rows, body, interval);
      return {
        items: groups.slice(0, limit),
        range,
        sampled: false,
        limited: groups.length > limit,
        limitReason: groups.length > limit ? 'rows' : null,
      };
    }
    case 'fields':
      return { ...page(discoverFields(rows), offset, limit), range, sampled: rows.length > 200 };
    case 'selectors': {
      const pairs = new Map();
      for (const {
        projectId,
        context: { environment },
      } of rows)
        pairs.set(projectId + environment, { projectId, environment });
      return { ...page([...pairs.values()], offset, limit), range };
    }
    case 'export':
      return { ...exportFile(rows, body), range };
    default:
      throw explorerError('Unknown demo operation.');
  }
}
