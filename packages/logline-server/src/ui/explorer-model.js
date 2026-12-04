import { t } from './preferences.js';

/** Keep validation messages localizable even if the reader changes language after an error. */
export function explorerError(messageKey, messageParams) {
  return Object.assign(new Error(t(messageKey, messageParams)), { messageKey, messageParams });
}

/** Public Explorer fields which can appear without a fields, context, or tags prefix. */
export const builtins = [
  'timestamp',
  'level',
  'message',
  'environment',
  'projectId',
  'eventId',
  'traceId',
  'sessionId',
  'release',
  'userId',
  'ingestKeyId',
];
const operators = new Map([
  ['>=', 'gte'],
  ['<=', 'lte'],
  ['!=', 'neq'],
  ['>', 'gt'],
  ['<', 'lt'],
  ['=', 'eq'],
]);
const fieldPattern = /^(?:(?:fields|context)(?:\.[A-Za-z_][\w-]{0,63}){1,4}|tags\.[A-Za-z_][\w-]{0,63})$/;
const numeric = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i;

export function validField(field) {
  return typeof field === 'string' && (builtins.includes(field) || fieldPattern.test(field));
}

function scalar(field, text, quoted) {
  if (field === 'level') return text.toUpperCase() === 'INFO' ? 'LOG' : text.toUpperCase();
  if (quoted || field.startsWith('tags.') || (builtins.includes(field) && field !== 'timestamp')) return text;
  if (numeric.test(text) && Number.isFinite(Number(text))) return Number(text);
  if (text === 'true' || text === 'false') return text === 'true';
  return text;
}

/** Parse free message text and field:value comparisons. Double quotes preserve scalar string types and whitespace. */
export function parseSearch(text) {
  const input = text.trim();
  const terms = [];
  const words = [];
  // Sticky matching prevents a malformed quote or missing value from silently dropping a filter.
  const token = /(?:([A-Za-z_][\w.-]*):(>=|<=|!=|>|<|=)?)?("(?:\\.|[^"\\])*"|[^"\s]+)(?=\s|$)/y;
  for (let index = 0; index < input.length;) {
    token.lastIndex = index;
    const match = token.exec(input);
    if (!match) throw explorerError('Check the quotes and values in your search.');
    const [, name, op, raw] = match;
    if (/^[\w.-]+:[<>=!]*$/.test(match[0])) throw explorerError('Enter a value after the field name.');
    const quoted = raw.startsWith('"');
    let value = raw;
    if (quoted) {
      try {
        value = JSON.parse(raw);
      } catch {
        throw explorerError('Use double quotes around text and escape embedded quotes with a backslash.');
      }
    }
    if (!name || (!quoted && raw.startsWith('//') && ['http', 'https'].includes(name))) {
      words.push(name ? match[0] : value);
    } else {
      const field = name === 'severity' ? 'level' : name;
      if (!validField(field))
        throw explorerError('Unknown field “{field}”. Use a built-in field or a fields.*, tags.*, or context.* path.', {
          field,
        });
      terms.push({ field, op: operators.get(op) ?? 'eq', value: scalar(field, value, quoted) });
    }
    index = token.lastIndex;
    while (/\s/.test(input[index] ?? '')) index++;
  }
  if (words.length) terms.push({ field: 'message', op: 'icontains', value: words.join(' ') });
  return terms;
}

/** Check whether a field and its typed scalar can be used as an Explorer equality predicate. */
export function validAttributeValue(field, value) {
  if (!validField(field)) return false;
  if (builtins.includes(field) && typeof value !== (field === 'timestamp' ? 'number' : 'string')) return false;
  if (field.startsWith('tags.') && typeof value !== 'string') return false;
  if (typeof value === 'string')
    return value.isWellFormed() && !value.includes('\0') && new TextEncoder().encode(value).length <= 1024;
  return typeof value === 'boolean' || Number.isFinite(value);
}

const dayMs = 86_400_000;
const timeUnits = { m: 60_000, h: 3_600_000, d: dayMs };

/** Return the UTC instant for an Explorer timestamp, or NaN for an invalid date, time, or zone. */
function instantMs(value) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)
  )
    return NaN;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return NaN;
  // Date.parse rolls a nonexistent day into the following month. Check the input's local date before applying its zone.
  const day = value.slice(0, 10);
  if (new Date(day + 'T00:00:00Z').toISOString().slice(0, 10) !== day) return NaN;
  return instant;
}

/** Read a preset or an API range and return its canonical query bounds and duration in milliseconds. */
function readWindow(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length === 2 && Object.hasOwn(value, 'start') && Object.hasOwn(value, 'end')) {
      const start = instantMs(value.start);
      const end = instantMs(value.end);
      const duration = end - start;
      if (!(duration > 0 && duration <= 30 * dayMs)) return undefined;
      const range = { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
      // The HTTP API accepts four-digit years, including after converting a zone offset to UTC.
      if (range.start.length !== 24 || range.end.length !== 24) return undefined;
      return { range, duration };
    }
    if (keys.length !== 1 || !Object.hasOwn(value, 'last')) return undefined;
    value = value.last;
  }
  const match = typeof value === 'string' && /^([1-9]\d{0,5})([mhd])$/.exec(value);
  if (!match) return undefined;
  const duration = Number(match[1]) * timeUnits[match[2]];
  return duration <= 30 * dayMs ? { range: { last: value }, duration } : undefined;
}

/** Return the authorized API query model. An omitted selector means all readable values. */
export function buildQuery({ period, project, environment, severity, search, attributeFilters = [] }) {
  const window = readWindow(period);
  if (!window) throw explorerError('Choose a valid time range of up to 30 days.');
  const query = { range: window.range };
  if (project) query.projectIds = [project];
  if (environment) query.environments = [environment];
  const terms = parseSearch(search);
  if (severity) terms.push({ field: 'level', op: 'eq', value: severity });
  for (const { field, op, value } of terms) {
    if (!validAttributeValue(field, value))
      throw explorerError('Invalid value for {field}. Use its scalar type and at most 1,024 UTF-8 bytes.', { field });
    if (typeof value === 'boolean' && op !== 'eq' && op !== 'neq')
      throw explorerError('Boolean values support only equality and inequality.');
  }
  if (!Array.isArray(attributeFilters)) throw explorerError('Choose a field and its values for each attribute filter.');
  const fields = new Set();
  let nodeCount = terms.length;
  for (const filter of attributeFilters) {
    const { field, values } = filter ?? {};
    if (!validField(field) || !Array.isArray(values) || !values.length || values.length > 16)
      throw explorerError('Choose a valid field with 1 to 16 values.');
    if (fields.has(field) || new Set(values).size !== values.length)
      throw explorerError('Use one filter per attribute and select each value once.');
    fields.add(field);
    for (const value of values) {
      if (!validAttributeValue(field, value))
        throw explorerError('Invalid value for {field}. Use its scalar type and at most 1,024 UTF-8 bytes.', { field });
    }
    // A singleton OR retains the chip when saving a view containing both a chip and a search term for the same field.
    terms.push({ or: values.map((value) => ({ field, op: 'eq', value })) });
    nodeCount += 1 + values.length;
  }
  if (terms.length > 16)
    throw explorerError('Use at most 16 conditions across search, severity and attribute filters.');
  if (nodeCount + (terms.length > 1 ? 1 : 0) > 40)
    throw explorerError('Use at most 40 filter nodes across this query.');
  if (terms.length) query.where = terms.length === 1 ? terms[0] : { and: terms };
  return query;
}

/** Serialize a scalar for a clickable event attribute. Quotes keep numeric-looking strings exact. */
export function searchTerm(field, value) {
  return `${field}:${JSON.stringify(value)}`;
}

/**
 * Return search text that adds an exact typed attribute predicate to the applied query.
 * Undefined means that the value or the resulting filter count cannot be represented.
 */
export function narrowSearch(settings, field, value) {
  if (!validAttributeValue(field, value)) return undefined;
  const term = searchTerm(field, value);
  if (parseSearch(term)[0].value !== value) return undefined;
  const { where } = buildQuery(settings);
  const terms = where?.and ?? (where ? [where] : []);
  const matches = (p) => p.op === 'eq' && p.field === field && p.value === value;
  if (terms.some((p) => matches(p) || (p.or?.length === 1 && matches(p.or[0])))) return settings.search;
  const search = [settings.search, term].filter(Boolean).join(' ');
  try {
    buildQuery({ ...settings, search });
    return search;
  } catch {
    return undefined;
  }
}

/** Test whether a field fits a row projection without duplicating or overlapping an existing path. */
export function canAddColumn(columns, field) {
  return (
    validField(field) &&
    columns.length < 24 &&
    !columns.some((name) => name === field || field.startsWith(name + '.') || name.startsWith(field + '.'))
  );
}

/** Use approximately sixty UTC buckets for a preset or an evaluated range, with at least one second per bucket. */
export function bucketSeconds(range) {
  const window = readWindow(range);
  if (!window) throw explorerError('Choose a valid time range of up to 30 days.');
  return Math.max(1, Math.ceil(window.duration / 60_000));
}

/** Restore only representable saved definitions. Rejecting a view must never silently widen its query. */
export function restoreView(definition) {
  const { query = {}, visualization = {}, sort = 'desc', columns } = definition;
  const { range = { last: '1h' }, projectIds = [], environments = [], where } = query;
  const window = typeof range === 'object' && readWindow(range);
  const { mode = 'rows', groupBy = [], metric } = visualization;
  const unsupported = () => {
    throw explorerError(
      'This saved view uses options outside the Web UI. Open its definition through the Explorer API.',
    );
  };
  if (
    definition.schemaVersion !== 1 ||
    !window ||
    projectIds.length > 1 ||
    environments.length > 1 ||
    environments.includes('') ||
    !['rows', 'groups'].includes(mode) ||
    groupBy.length > 1 ||
    (mode === 'groups' && groupBy.length !== 1) ||
    (metric && metric.op !== 'count') ||
    visualization.intervalSeconds !== undefined ||
    (visualization.style && visualization.style !== 'bar')
  )
    unsupported();
  let severity = '';
  let message;
  const tokens = [];
  const attributeFilters = [];
  const terms = where?.and ?? (where ? [where] : []);
  if (
    !Array.isArray(terms) ||
    (where !== undefined && !terms.length) ||
    (where?.and && Object.keys(where).length !== 1)
  )
    unsupported();
  for (const term of terms) {
    if (term?.or) {
      const leaves = term.or;
      const field = leaves[0]?.field;
      if (
        Object.keys(term).length !== 1 ||
        !Array.isArray(leaves) ||
        !leaves.length ||
        !leaves.every((p) => p?.op === 'eq' && p.field === field && Object.keys(p).length === 3)
      )
        unsupported();
      attributeFilters.push({ field, values: leaves.map((p) => p.value) });
      continue;
    }
    const { field, op, value } = term ?? {};
    if (!validAttributeValue(field, value) || Object.keys(term).length !== 3) unsupported();
    if (field === 'level' && op === 'eq' && !severity && ['TRACE', 'DEBUG', 'LOG', 'WARN', 'ERROR'].includes(value)) {
      severity = value;
    } else if (op === 'icontains' && field === 'message' && message === undefined && value !== '') {
      message = JSON.stringify(value);
    } else {
      const operator = [...operators].find(([, name]) => name === op);
      if (!operator) unsupported();
      const token = `${field}:${op === 'eq' ? '' : operator[0]}${JSON.stringify(value)}`;
      // Some externally created level values cannot survive the UI's level alias normalization.
      if (parseSearch(token)[0].value !== value) unsupported();
      tokens.push(token);
    }
  }
  if (message !== undefined) tokens.push(message);
  const restored = {
    period: window.range.last ?? window.range,
    project: projectIds[0] ?? '',
    environment: environments[0] ?? '',
    severity,
    search: tokens.join(' '),
    attributeFilters,
    sort,
    columns,
    mode,
    groupField: groupBy[0] ?? 'level',
  };
  try {
    buildQuery(restored);
  } catch {
    unsupported();
  }
  return restored;
}
