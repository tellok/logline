const levels = new Set(['TRACE', 'DEBUG', 'LOG', 'WARN', 'ERROR']);
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const text = (value, max) =>
  typeof value === 'string' &&
  value.length <= max &&
  value.isWellFormed() &&
  !value.includes('\0') &&
  Buffer.byteLength(value) <= max;
const identity = (value) => text(value, 128) && value.trim().length > 0;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// Tags stay flat and queryable: bounded keys within the Explorer segment pattern, short string values.
const tagKey = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const tags = (value) =>
  object(value) &&
  Object.keys(value).length <= 16 &&
  Object.entries(value).every(([key, item]) => tagKey.test(key) && text(item, 256) && item.length > 0);

export const fault = (status, code, message, extra = {}) =>
  Object.assign(new Error(message), { status, code, ...extra });

// Reject pathological nesting and PostgreSQL-incompatible strings/numbers before batch persistence.
function safeJson(value, depth = 0) {
  if (depth > 24) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return text(value, 65536);
  return typeof value === 'object' && Object.entries(value).every(([k, v]) => text(k, 1024) && safeJson(v, depth + 1));
}

/** Validate envelope-wide identity separately: missing or repeated IDs cannot be acknowledged unambiguously. */
export function envelope(body, maxEvents) {
  if (
    !object(body) ||
    typeof body.projectId !== 'string' ||
    !uuid.test(body.projectId) ||
    Object.keys(body).some((key) => !['projectId', 'events'].includes(key)) ||
    !Array.isArray(body.events) ||
    !body.events.length
  )
    throw fault(400, 'invalid_batch', 'Expected only projectId and a nonempty events array.');
  if (body.events.length > maxEvents) throw fault(413, 'batch_limit', 'Batch event limit exceeded.');
  const ids = new Set();
  for (const e of body.events) {
    if (!object(e) || !identity(e.id) || ids.has(e.id))
      throw fault(400, 'invalid_event_id', 'Every event needs a distinct nonempty ID of at most 128 bytes.');
    ids.add(e.id);
  }
  return body.projectId.toLowerCase();
}

/** Validate the event shape without re-encoding an input already retained in raw form. */
export function validEvent(event) {
  return (
    object(event) &&
    !Object.hasOwn(event, 'ingestKeyId') &&
    Number.isSafeInteger(event.timestamp) &&
    event.timestamp >= 0 &&
    event.timestamp <= 253402300799999 &&
    levels.has(event.level) &&
    text(event.message, 65536) &&
    (event.fields === undefined || object(event.fields)) &&
    (event.tags === undefined || tags(event.tags)) &&
    (event.context === undefined ||
      (object(event.context) &&
        ['traceId', 'sessionId', 'userId', 'environment', 'release'].every(
          (k) => event.context[k] === undefined || text(event.context[k], 1024),
        ))) &&
    safeJson(event)
  );
}

/** Partition identifiable events and optionally retain their serialized form for the durable raw queue. */
export function partition(events, withRaw = false) {
  const valid = [],
    rejectedEventIds = [];
  for (const event of events) {
    if (validEvent(event)) {
      const raw = JSON.stringify(event),
        bytes = Buffer.byteLength(raw);
      if (bytes <= 65536) {
        valid.push(withRaw ? { event, bytes, raw } : { event, bytes });
        continue;
      }
    }
    rejectedEventIds.push(event.id);
  }
  return { valid, rejectedEventIds };
}
