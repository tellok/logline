import { builtins, validField } from './explorer-model.js';
import {
  formatDate,
  formatDateTime,
  formatNumber,
  formatTime,
  getLocale,
  getTimeZone,
  sameDay,
  t,
} from './preferences.js';

const byId = (id) => document.getElementById(id);
const levels = ['LOG', 'DEBUG', 'TRACE', 'WARN', 'ERROR'];
const levelNames = { LOG: 'Log', DEBUG: 'Debug', TRACE: 'Trace', WARN: 'Warn', ERROR: 'Error' };
const fieldNames = {
  timestamp: 'Timestamp',
  level: 'Level',
  message: 'Message',
  'tags.service': 'Service',
  projectId: 'Project',
};
function fieldLabel(name) {
  if (Object.hasOwn(fieldNames, name)) return t(fieldNames[name]);
  return builtins.includes(name) ? t(name) : name;
}

let cancelSelection;

/** Let Live defer refreshing the displayed axis until the current primary-pointer gesture finishes. */
export function isChartSelecting() {
  return cancelSelection !== undefined;
}

function node(tag, text, className) {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  if (className) result.className = className;
  return result;
}
function svg(name, attributes) {
  const result = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attributes)) result.setAttribute(key, value);
  return result;
}
function icon(name, className = 'icon') {
  const wrapper = svg('svg', { class: className, 'aria-hidden': 'true' });
  wrapper.append(svg('use', { href: '#' + name }));
  return wrapper;
}
function button(name, action, className = 'btn') {
  const result = node('button', name, className);
  result.type = 'button';
  result.addEventListener('click', action);
  return result;
}

function textValue(value) {
  if (value === null || value === undefined) return '—';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}
function levelBadge(level) {
  const style = levels.includes(level) ? level.toLowerCase() : 'unknown';
  const badge = node('span', undefined, 'badge badge-' + style);
  badge.append(node('i', undefined, 'dot ' + style), levels.includes(level) ? t(levelNames[level]) : textValue(level));
  return badge;
}
function setLevel(level) {
  const select = byId('severity');
  select.value = select.value === level ? '' : level;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

// Render civil time in the selected zone while keeping the axis linear in elapsed milliseconds.
function tickLabel(instant, duration, crossesDay) {
  if (duration >= 4 * 86_400_000) return formatDate(instant);
  const precision = duration >= 4 * 60_000 ? 'minute' : duration >= 4000 ? 'second' : 'millisecond';
  const clock = formatTime(instant, precision);
  return crossesDay ? formatDate(instant) + ' ' + clock : clock;
}

/** Map a horizontal drag to the chart's rendered half-open interval, including partial buckets at its edges. */
function enableSelection(chart, tip, start, end, onSelectRange) {
  chart.classList.add('selectable-plot');
  chart.addEventListener('pointerdown', (down) => {
    if (!down.isPrimary || down.button !== 0 || isChartSelecting()) return;
    const bounds = chart.getBoundingClientRect();
    if (bounds.width <= 0) return;
    const fraction = (x) => Math.max(0, Math.min(1, (x - bounds.left) / bounds.width));
    const origin = fraction(down.clientX);
    const pointerId = down.pointerId;
    const overlay = svg('rect', { class: 'chart-selection', y: 0, height: 100, 'aria-hidden': true });
    const listeners = new AbortController();
    const options = { signal: listeners.signal };

    function cancel() {
      listeners.abort();
      overlay.remove();
      cancelSelection = undefined;
      if (chart.hasPointerCapture(pointerId)) chart.releasePointerCapture(pointerId);
    }

    chart.setPointerCapture(pointerId);
    cancelSelection = cancel;
    chart.addEventListener(
      'pointermove',
      (event) => {
        if (event.pointerId !== pointerId) return;
        const current = fraction(event.clientX);
        const distance = Math.abs(current - origin);
        if (distance * bounds.width < 4) {
          overlay.remove();
          return;
        }
        tip.hidden = true;
        overlay.setAttribute('x', Math.min(current, origin) * 1000);
        overlay.setAttribute('width', distance * 1000);
        if (!overlay.parentNode) chart.append(overlay);
      },
      options,
    );
    chart.addEventListener(
      'pointerup',
      (event) => {
        if (event.pointerId !== pointerId) return;
        const current = fraction(event.clientX);
        cancel();
        if (Math.abs(current - origin) * bounds.width < 4) return;
        const left = Math.round(start + Math.min(current, origin) * (end - start));
        const right = Math.round(start + Math.max(current, origin) * (end - start));
        if (left < right) onSelectRange({ start: new Date(left).toISOString(), end: new Date(right).toISOString() });
      },
      options,
    );
    for (const type of ['pointercancel', 'lostpointercapture']) {
      chart.addEventListener(
        type,
        (event) => {
          if (event.pointerId === pointerId) cancel();
        },
        options,
      );
    }
    document.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          cancel();
        }
      },
      options,
    );
    window.addEventListener('blur', cancel, options);
  });
}

/** Draw the authorized count series on a continuous UTC axis, including empty buckets and partial edge buckets. */
export function renderChart({ items, range, intervalSeconds }, onSelectRange) {
  cancelSelection?.();
  const selectable = typeof onSelectRange === 'function';
  byId('chart-hint').hidden = !selectable;
  const start = Date.parse(range.start),
    end = Date.parse(range.end);
  const interval = intervalSeconds * 1000;
  const first = Math.floor(start / interval) * interval;
  const count = Math.ceil((end - first) / interval);
  const bins = Array.from({ length: count }, () => new Map());
  for (const { bucket, group, value } of items) {
    const bin = bins[Math.floor((bucket - first) / interval)];
    const level = group[0];
    if (!bin || !levels.includes(level)) continue;
    bin.set(level, value);
  }
  const max = Math.max(1, ...bins.map((bin) => [...bin.values()].reduce((sum, v) => sum + v, 0)));
  const scale = 10 ** Math.floor(Math.log10(max));
  const step = Math.max(1, Math.ceil(max / 3 / (scale / 2)) * (scale / 2));
  const top = step * 3;
  const plot = byId('chart');
  const axis = node('div', undefined, 'y-axis');
  for (let line = 3; line >= 0; line--) axis.append(node('span', formatNumber(step * line)));
  const frame = node('div', undefined, 'plot');
  const chart = svg('svg', {
    viewBox: '0 0 1000 100',
    preserveAspectRatio: 'none',
    role: 'img',
    'aria-label':
      t('Event count per time bucket in {zone}, stacked by severity.', { zone: getTimeZone() }) +
      (selectable ? ' ' + t('Drag horizontally to select a time range.') : ''),
  });
  for (let i = 0; i <= 3; i++)
    chart.append(svg('line', { x1: 0, x2: 1000, y1: (100 * i) / 3, y2: (100 * i) / 3, class: 'grid-line' }));
  const tip = node('output', '', 'chart-tooltip');
  tip.hidden = true;
  if (selectable) enableSelection(chart, tip, start, end, onSelectRange);
  bins.forEach((bin, i) => {
    const bucketStart = first + i * interval;
    const x = ((Math.max(start, bucketStart) - start) / (end - start)) * 1000;
    const right = ((Math.min(end, bucketStart + interval) - start) / (end - start)) * 1000;
    const width = right - x;
    const group = svg('g', { class: 'bucket' });
    let y = 100,
      sum = 0;
    for (const level of levels) {
      const value = bin.get(level) ?? 0;
      if (!value) continue;
      sum += value;
      const height = (value / top) * 100;
      y -= height;
      group.append(
        svg('rect', { x: x + width * 0.08, y, width: width * 0.82, height, class: 'fill-' + level.toLowerCase() }),
      );
    }
    group.append(svg('rect', { x, y: 0, width, height: 100, class: 'hit-area' }));
    group.addEventListener('pointerenter', () => {
      if (isChartSelecting()) return;
      tip.textContent = t('{time} · {count} events', {
        time: formatDateTime(Math.max(bucketStart, start)),
        count: formatNumber(sum),
      });
      tip.hidden = false;
    });
    chart.append(group);
  });
  chart.addEventListener('pointerleave', () => {
    tip.hidden = true;
  });
  frame.append(chart, tip);
  plot.replaceChildren(axis, frame);
  if (!items.length) frame.append(node('span', t('No events in this time range'), 'chart-empty'));
  const times = byId('chart-times');
  times.replaceChildren();
  const durationMs = end - start;
  const ticks = durationMs >= 4 ? 4 : 1;
  const crossesDay = !sameDay(start, end);
  const instants = Array.from({ length: ticks + 1 }, (_, i) => Math.round(start + (durationMs * i) / ticks));
  const labels = instants.map((instant) => tickLabel(instant, durationMs, crossesDay));
  const repeated = new Set(labels.filter((label, index) => labels.indexOf(label) !== index));
  const offset = repeated.size
    ? new Intl.DateTimeFormat(getLocale(), { timeZone: getTimeZone(), timeZoneName: 'shortOffset' })
    : undefined;
  times.classList.toggle(
    'wide-time-labels',
    ticks === 4 && (durationMs < 4 * 60_000 || (crossesDay && durationMs < 4 * 86_400_000) || repeated.size > 0),
  );
  for (const [i, instant] of instants.entries()) {
    const label = labels[i];
    const suffix = repeated.has(label)
      ? offset.formatToParts(instant).find((part) => part.type === 'timeZoneName').value
      : '';
    const tick = node('span', suffix ? label + ' ' + suffix : label);
    tick.title = formatDateTime(instant);
    times.append(tick);
  }
  const duration =
    intervalSeconds % 3600 === 0
      ? t('{count}h', { count: formatNumber(intervalSeconds / 3600) })
      : intervalSeconds % 60 === 0
        ? t('{count}m', { count: formatNumber(intervalSeconds / 60) })
        : t('{count}s', { count: formatNumber(intervalSeconds) });
  byId('bucket-size').textContent = t('{duration} buckets · {zone}', { duration, zone: getTimeZone() });
  for (const quick of document.querySelectorAll('[data-quick-level]')) {
    quick.setAttribute('aria-pressed', String(quick.dataset.quickLevel === byId('severity').value));
  }
}
function emptyRow(span, title) {
  const row = node('tr');
  const cell = node('td', undefined, 'empty-cell');
  cell.colSpan = span;
  cell.append(
    icon('search-icon'),
    node('strong', t(title)),
    node('span', t('Try a wider time range or change your filters.')),
  );
  row.append(cell);
  return row;
}
function severityCell(level) {
  const cell = node('td');
  cell.dataset.field = 'level';
  cell.title = level || t('Unknown');
  const dot = node('span', undefined, 'dot ' + (levels.includes(level) ? level.toLowerCase() : 'unknown'));
  dot.setAttribute('role', 'img');
  dot.setAttribute('aria-label', cell.title);
  cell.append(dot);
  return cell;
}
function tableCell(name, value, projects, showDate = false) {
  const cell = node('td');
  cell.dataset.field = name;
  if (name === 'timestamp' && Number.isFinite(value)) {
    const iso = new Date(value).toISOString();
    const clock = formatTime(value, 'millisecond');
    const fraction = clock.match(/[.,٫]\p{Nd}{3}$/u)?.[0] ?? '';
    const time = node(
      'time',
      (showDate ? formatDate(value) + ' ' : '') + clock.slice(0, clock.length - fraction.length),
      'event-time',
    );
    if (fraction) time.append(node('span', fraction, 'fraction'));
    time.dateTime = iso;
    time.title = formatDateTime(value);
    cell.append(time);
  } else if (name === 'level') cell.append(levelBadge(value));
  else {
    const text =
      name === 'projectId'
        ? (projects.find((p) => p.projectId === value)?.displayName ?? textValue(value))
        : textValue(value);
    const element = node('span', text, name === 'tags.service' && value != null ? 'service-tag' : 'cell-text');
    element.dir = 'auto';
    element.title = text;
    cell.append(element);
  }
  return cell;
}
/** Render projected rows. Detail lookups use the server-supplied identity even when the ID columns are hidden. */
export function renderRows({ items, identities, columns, sort, projects = [], range, onDetail, onSort }) {
  const showDate = range && !sameDay(Date.parse(range.start), Date.parse(range.end) - 1);
  const head = byId('logs-head');
  head.replaceChildren();
  for (const name of columns) {
    const th = node('th');
    th.scope = 'col';
    th.dataset.field = name;
    if (name === 'timestamp') {
      th.setAttribute('aria-sort', sort === 'desc' ? 'descending' : 'ascending');
      const btn = button(t('Timestamp'), onSort, 'sort');
      btn.append(icon('arrow-down', sort === 'desc' ? 'sort-arrow' : 'sort-arrow flip-vertical'));
      th.append(btn);
    } else if (name === 'level') th.setAttribute('aria-label', fieldLabel(name));
    else th.textContent = fieldLabel(name);
    head.append(th);
  }
  head.append(node('th', '', 'row-open'));
  const body = byId('logs-body');
  body.replaceChildren(
    ...items.map((row, i) => {
      const tr = node('tr', undefined, 'event-row');
      for (const name of columns) {
        tr.append(name === 'level' ? severityCell(row.level) : tableCell(name, row[name], projects, showDate));
      }
      const cell = node('td', undefined, 'row-open');
      const open = button(
        undefined,
        (event) => {
          event.stopPropagation();
          onDetail(identities[i]);
        },
        'open-event',
      );
      open.append(icon('chevron'));
      open.setAttribute(
        'aria-label',
        t('Open log details for {message}', { message: row.message ?? identities[i].eventId }),
      );
      cell.append(open);
      tr.append(cell);
      tr.addEventListener('click', () => onDetail(identities[i]));
      return tr;
    }),
  );
  if (!items.length) body.append(emptyRow(columns.length + 1, 'No matching logs'));
}

/** Render group values returned by the selected aggregate query in descending count order. */
export function renderGroups({ items, groupBy, onSamples, canFilter }) {
  byId('logs-head').replaceChildren(...[...groupBy.map(fieldLabel), t('Events'), ''].map((name) => node('th', name)));
  const body = byId('logs-body');
  body.replaceChildren(
    ...items.map(({ group, value }) => {
      const tr = node('tr');
      group.forEach((field, i) => tr.append(tableCell(groupBy[i], field, [], true)));
      const action = node('td', undefined, 'sample-action');
      if (canFilter(groupBy[0], group[0])) {
        const samples = button(t('View logs'), () => onSamples(groupBy[0], group[0]), 'btn');
        samples.append(icon('chevron'));
        action.append(samples);
      }
      tr.append(node('td', formatNumber(value), 'count-cell'), action);
      return tr;
    }),
  );
  if (!items.length) body.append(emptyRow(groupBy.length + 2, 'No matching groups'));
}

// A literal dotted key may look like a nested path but identifies a different JSON attribute.
function attributes(object, parent, list, actions, allowedPath = true) {
  for (const [key, value] of Object.entries(object)) {
    const name = parent ? parent + '.' + key : key;
    const selectable = allowedPath && !key.includes('.');
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length) {
      attributes(value, name, list, actions, selectable);
      continue;
    }
    const term = node('dt', name);
    const def = node('dd');
    const label = name === 'timestamp' && Number.isFinite(value) ? formatDateTime(value) : textValue(value);
    const projected = parent || ['timestamp', 'message', 'projectId', 'eventId', 'ingestKeyId', 'level'].includes(key);
    if (selectable && projected && validField(name)) {
      if (actions.canFilter(name, value)) {
        const filter = button(label, () => actions.onFilter(name, value), 'attribute-filter');
        filter.title = t('Filter logs by this value');
        def.append(filter);
      } else def.append(node('span', label));
      const menu = node('details', undefined, 'attribute-menu');
      menu.name = 'attribute-actions';
      const toggle = node('summary', '⋯');
      toggle.title = t('Actions for {field}', { field: name });
      toggle.setAttribute('aria-label', toggle.title);
      const choices = node('div', undefined, 'attribute-choices');
      choices.append(button(t('Group by attribute'), () => actions.onGroup(name)));
      if (actions.canAddColumn(name)) choices.append(button(t('Add as column'), () => actions.onAddColumn(name)));
      menu.append(toggle, choices);
      def.append(menu);
    } else def.textContent = label;
    list.append(term, def);
  }
}

/** Display an event's structured attributes, related-event lookups and full JSON payload. */
export function renderDetail(item, actions) {
  const root = byId('panel-content');
  const header = node('div', undefined, 'dialog-header');
  const close = button(undefined, actions.onBack, 'btn icon-btn');
  close.setAttribute('aria-label', t('Close log details'));
  close.append(icon('close-icon'));
  header.append(node('h2', t('Log details')), close);
  const body = node('div', undefined, 'dialog-body detail-body');
  const meta = node('div', undefined, 'detail-meta');
  const when = node('time', formatDateTime(item.timestamp));
  when.dateTime = new Date(item.timestamp).toISOString();
  meta.append(levelBadge(item.level), when);
  const { message, ...details } = item;
  body.append(meta, node('p', message, 'detail-message'), node('h3', t('Attributes')));
  const list = node('dl', undefined, 'attributes');
  attributes(details, '', list, actions);
  body.append(list);
  const context = node('section', undefined, 'related');
  context.append(node('h3', t('Related logs')));
  const nav = node('div', undefined, 'related-controls');
  const result = node('div');
  result.id = 'detail-context';
  result.setAttribute('aria-live', 'polite');
  for (const [mode, label] of [
    ['nearby', 'Nearby'],
    ['trace', 'Same trace'],
    ['session', 'Same session'],
  ]) {
    const btn = button(
      t(label),
      () => {
        for (const sibling of nav.children) sibling.setAttribute('aria-pressed', String(sibling === btn));
        result.textContent = t('Loading related logs…');
        actions.onContext(mode);
      },
      'btn',
    );
    btn.disabled = (mode === 'trace' && !item.context?.traceId) || (mode === 'session' && !item.context?.sessionId);
    nav.append(btn);
  }
  context.append(nav, result);
  body.append(context);
  const raw = node('details', undefined, 'raw-event');
  raw.append(node('summary', t('Raw event JSON')), node('pre', JSON.stringify(item, null, 2)));
  body.append(raw);
  root.replaceChildren(header, body);
  // The loaded event replaces the dialog's original focus target.
  close.focus();
}

/** Replace the active related-events list. Selecting a result uses its own project and event identity. */
export function renderContext(items, onDetail, limited) {
  const root = byId('detail-context');
  root.replaceChildren(
    ...items.map((item) => {
      const btn = button(
        undefined,
        () => onDetail({ projectId: item.projectId, eventId: item.eventId }),
        'context-row',
      );
      const time = node('time', formatTime(item.timestamp, 'millisecond'), 'event-time');
      time.dateTime = new Date(item.timestamp).toISOString();
      time.title = formatDateTime(item.timestamp);
      time.setAttribute('aria-label', time.title);
      btn.append(levelBadge(item.level), time, node('span', item.message));
      return btn;
    }),
  );
  if (!items.length) root.textContent = t('No related logs found.');
  if (limited) root.append(node('small', t('Showing the closest matching logs.')));
}

for (const quick of document.querySelectorAll('[data-quick-level]'))
  quick.addEventListener('click', () => setLevel(quick.dataset.quickLevel));
byId('guide').addEventListener('click', () => byId('guide-panel').showModal());
/** Keep the translated label in sync with the existing sidebar state. */
export function syncSidebar() {
  const toggle = byId('collapse-sidebar');
  const collapsed = toggle.closest('.explorer-app').classList.contains('sidebar-collapsed');
  const label = t(collapsed ? 'Expand sidebar' : 'Collapse sidebar');
  toggle.setAttribute('aria-expanded', String(!collapsed));
  toggle.setAttribute('aria-label', label);
  toggle.title = label;
  toggle.querySelector('span').textContent = label;
}
byId('collapse-sidebar').addEventListener('click', (event) => {
  event.currentTarget.closest('.explorer-app').classList.toggle('sidebar-collapsed');
  syncSidebar();
});
document.addEventListener('keydown', (event) => {
  if (
    event.key !== '/' ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.target.closest('input,textarea,select,dialog,[contenteditable]') ||
    document.querySelector('dialog[open]')
  )
    return;
  event.preventDefault();
  byId('search').focus();
});
