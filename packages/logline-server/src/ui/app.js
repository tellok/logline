import { languages } from './languages.js';
import { formatNumber, formatRange, getPreferences, setPreferences, supportedTimeZones, t } from './preferences.js';
import { localizePage } from './static-i18n.js';
import { demoRequest } from './demo.js';
import { createAttributeSearch } from './attribute-search.js';
import {
  buildQuery,
  bucketSeconds,
  builtins,
  canAddColumn,
  explorerError,
  narrowSearch,
  restoreView,
  validField,
} from './explorer-model.js';
import {
  isChartSelecting,
  renderChart,
  renderRows,
  renderGroups,
  renderDetail,
  renderContext,
  syncSidebar,
} from './explorer-visuals.js';

const el = (id) => document.getElementById(id);
const apiRoot = new URL('../api/v1/explorer/', import.meta.url);
const pageSize = 25;
const metadataLifetimeMs = 60_000;
const defaultColumns = ['timestamp', 'level', 'message', 'tags.service'];
const defaultTableColumns = tableColumns(defaultColumns);
const defaults = () => ({
  period: '1h',
  project: '',
  environment: '',
  severity: '',
  search: '',
  attributeFilters: [],
  columns: [...defaultColumns],
  sort: 'desc',
  mode: 'rows',
  groupField: 'level',
});

let settings = defaults();
let token;
let expired = false;
let projects = [];
let refreshProjects = false;
let fields = [...builtins];
let fieldDetails = [];
let environments = [];
let rows = { items: [], identities: [], nextCursor: null };
let groups = { items: [] };
let chartSeries;
let statusText;
let page = 0;
let cursors = [undefined];
let requestEpoch = 0;
let accountEpoch = 0;
let panelEpoch = 0;
let loading = false;
let live = false;
let timer;
let metadataScope;
let metadataExpiresAt = 0;
let controller = new AbortController();

const attributeSearch = createAttributeSearch({
  getFields() {
    const scope = {
      range: typeof settings.period === 'string' ? { last: settings.period } : settings.period,
      ...(settings.project && { projectIds: [settings.project] }),
    };
    const known = new Map(
      builtins.map((name) => [name, { name, types: [name === 'timestamp' ? 'number' : 'string'] }]),
    );
    if (metadataScope === JSON.stringify(scope)) {
      for (const item of fieldDetails) {
        if (item.types.some((type) => ['number', 'string', 'boolean'].includes(type))) known.set(item.name, item);
      }
    }
    return [...known.values()];
  },
  getFilters: () => settings.attributeFilters,
  getSearch: () => settings.search,
  getQuery: (field) =>
    buildQuery({ ...settings, attributeFilters: settings.attributeFilters.filter((item) => item.field !== field) }),
  request,
  onApply(attributeFilters) {
    buildQuery({ ...settings, attributeFilters });
    settings.attributeFilters = attributeFilters;
    reload();
  },
  onSearch(search) {
    try {
      buildQuery({ ...settings, search });
      settings.search = search;
      reload();
    } catch (error) {
      status(() => errorMessage(error), true);
    }
  },
});

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, action, className = 'btn') {
  const node = element('button', text, className);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}
function option(value, title) {
  return new Option(title, value);
}
function options(id, list, value) {
  const select = el(id);
  select.replaceChildren(...list.map(([key, title]) => option(key, title)));
  if (value && !list.some(([key]) => key === value)) select.add(option(value, value));
  select.value = value;
}
function errorMessage(error) {
  return error.messageKey ? t(error.messageKey, error.messageParams) : error.message;
}
function status(message = '', isError = false) {
  statusText = message;
  el('status').dataset.kind = isError ? 'error' : 'info';
  paintStatus();
}
function paintStatus() {
  const node = el('status');
  node.textContent = typeof statusText === 'function' ? statusText() : statusText ? t(statusText) : '';
  node.hidden = !node.textContent;
}
function label(id, value) {
  const node = el(id);
  (node.querySelector('[data-label]') ?? node).textContent = value;
}
function paintChart() {
  const empty = {
    items: [],
    range: { start: new Date(Date.now() - 3600000).toISOString(), end: new Date().toISOString() },
    intervalSeconds: 60,
  };
  renderChart(chartSeries ?? empty, chartSeries ? applyTimeRange : undefined);
  el('total-count').textContent = chartSeries
    ? formatNumber(chartSeries.items.reduce((total, bucket) => total + bucket.value, 0)) +
      (chartSeries.limited ? '+' : '')
    : '—';
}

/** Keep the PAT in this module's memory. All browser API requests use the local Explorer origin. */
async function remoteRequest(credential, path, body, options = {}) {
  const response = await fetch(new URL(path, apiRoot), {
    method: body === undefined ? 'GET' : 'POST',
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + credential,
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    ...options,
  });
  if (!response.ok) {
    const failure = (await response.json().catch(() => ({}))).error;
    const error = failure?.message
      ? new Error(failure.message)
      : explorerError('Explorer returned HTTP {code}.', { code: response.status });
    throw Object.assign(error, {
      status: response.status,
      code: failure?.code,
    });
  }
  return response.json();
}
async function request(path, body, options) {
  if (expired) throw explorerError('Reconnect with a valid personal access token.');
  if (!token) return demoRequest(path, body, options);
  const epoch = accountEpoch;
  try {
    return await remoteRequest(token, path, body, options);
  } catch (error) {
    if (epoch === accountEpoch && !options?.signal?.aborted && [401, 403].includes(error.status)) {
      discardAccess(error.status);
    }
    throw error;
  }
}

/** Walk authorized list pages until the endpoint's offset budget is reached. */
async function list(path, body, signal, read = request) {
  const items = [];
  let offset = 0;
  do {
    const result =
      body === undefined
        ? await read(`${path}?limit=100&offset=${offset}`, undefined, { signal })
        : await read(path, { ...body, limit: 100, offset }, { signal });
    items.push(...result.items);
    offset = result.nextOffset;
    signal?.throwIfAborted();
  } while (offset != null);
  return items;
}

function syncTimeControl() {
  const select = el('period');
  const period = settings.period;
  select.querySelector('option[data-view-period]')?.remove();
  if (typeof period === 'string') {
    if (![...select.options].some((entry) => entry.value === period)) {
      const unit = period.slice(-1);
      const count = Number(period.slice(0, -1));
      const keys = {
        m: ['Last minute', 'Last {count} minutes'],
        h: ['Last hour', 'Last {count} hours'],
        d: ['Last day', 'Last {count} days'],
      };
      const entry = option(period, t(keys[unit][count === 1 ? 0 : 1], { count: formatNumber(count) }));
      entry.dataset.viewPeriod = '';
      select.add(entry);
    }
    select.value = period;
    select.removeAttribute('title');
    return;
  }
  const range = formatRange(period.start, period.end);
  const entry = option('custom', range);
  entry.dataset.viewPeriod = '';
  select.add(entry);
  select.value = 'custom';
  select.title = range;
}

function syncControls({ displayChanged = false } = {}) {
  if (displayChanged) attributeSearch.localize();
  else attributeSearch.sync();
  options(
    'project',
    [['', t('All projects')], ...projects.map((p) => [p.projectId, p.displayName || p.slug])],
    settings.project,
  );
  options('environment', [['', t('All environments')], ...environments.map((v) => [v, v])], settings.environment);
  options(
    'group-field',
    fields.map((f) => [f, f]),
    settings.groupField,
  );
  el('severity').value = settings.severity;
  syncTimeControl();
  el('workspace-name').textContent = t(token || expired ? 'Server workspace' : 'Demo workspace');
  el('workspace-status').textContent = t(expired ? 'Disconnected' : token ? 'Connected' : 'Sample data');
  label('connection', t(expired ? 'Reconnect' : token ? 'Connection' : 'Connect server'));
  const grouped = settings.mode === 'groups';
  el('mode-logs').setAttribute('aria-pressed', String(!grouped));
  el('mode-groups').setAttribute('aria-pressed', String(grouped));
  el('group-field').hidden = !grouped;
  el('columns').disabled = grouped;
  updateNavigation();
}

function updateNavigation() {
  const grouped = settings.mode === 'groups';
  for (const shortcut of document.querySelectorAll('[data-quick-level]')) {
    shortcut.setAttribute('aria-pressed', String(shortcut.dataset.quickLevel === settings.severity));
  }
  el('previous').disabled = loading || grouped || page === 0;
  el('next').disabled = loading || grouped || !rows.nextCursor;
  const liveButton = el('live');
  liveButton.disabled =
    expired || grouped || typeof settings.period !== 'string' || settings.sort !== 'desc' || page !== 0;
  liveButton.title = liveButton.disabled
    ? t('Live requires a rolling time range and the first page of newest-first logs.')
    : t('Refresh the newest matching logs every five seconds');
  liveButton.setAttribute('aria-pressed', String(live));
  el('refresh').disabled = loading;
  el('page-controls').hidden = grouped;
  el('page-info').textContent = t('Page {page}', { page: formatNumber(page + 1) });
}
// Pin severity for display while retaining the requested field order for saved views and exports.
function tableColumns(fields) {
  return fields.includes('level') ? ['level', ...fields.filter((field) => field !== 'level')] : fields;
}

function paintRows() {
  const columns = tableColumns(settings.columns);
  const standardColumns =
    settings.mode === 'rows' &&
    columns.length === defaultTableColumns.length &&
    columns.every((field, index) => field === defaultTableColumns[index]);
  el('results-table').classList.toggle('standard-log-columns', standardColumns);
  if (settings.mode === 'groups') {
    renderGroups({ ...groups, groupBy: [settings.groupField], canFilter, onSamples: showMatchingRows });
    el('result-count').textContent = t('{count} groups', {
      count: formatNumber(groups.items.length) + (groups.limited ? '+' : ''),
    });
  } else {
    renderRows({
      ...rows,
      projects,
      columns,
      sort: settings.sort,
      onDetail: openDetail,
      onSort: () => {
        settings.sort = settings.sort === 'desc' ? 'asc' : 'desc';
        if (settings.sort === 'asc') stopLive();
        reload();
      },
    });
    const first = page * pageSize + 1;
    el('result-count').textContent = rows.items.length
      ? t('{first}–{last} of {total} logs', {
          first: formatNumber(first),
          last: formatNumber(first + rows.items.length - 1),
          total: el('total-count').textContent,
        })
      : t('0 matching logs');
  }
  updateNavigation();
}
function clearData() {
  rows = { items: [], identities: [], nextCursor: null };
  groups = { items: [] };
  page = 0;
  cursors = [undefined];
  chartSeries = undefined;
  paintChart();
  paintRows();
}

async function discover(query, epoch, signal) {
  const scope = { range: query.range, ...(query.projectIds && { projectIds: query.projectIds }) };
  const key = JSON.stringify(scope);
  if (key === metadataScope && Date.now() < metadataExpiresAt) return;
  const selectors = await list('selectors', { query: scope }, signal);
  const attributes = await list('fields', { query: scope }, signal);
  if (epoch !== requestEpoch) return;
  environments = [
    ...new Set(selectors.map((s) => s.environment).filter((s) => typeof s === 'string' && s.length)),
  ].sort();
  fields = [...new Set([...builtins, ...attributes.map((f) => f.name), ...settings.columns])];
  fieldDetails = attributes;
  metadataScope = key;
  // The same rolling preset can contain newly ingested attributes and environments on later Live ticks.
  metadataExpiresAt = query.range.last ? Date.now() + metadataLifetimeMs : Infinity;
  attributeSearch.sync();
  options('environment', [['', t('All environments')], ...environments.map((v) => [v, v])], settings.environment);
  options(
    'group-field',
    fields.map((f) => [f, f]),
    settings.groupField,
  );
}

/** Each live tick re-evaluates the complete first page and time series. An epoch isolates concurrent navigation. */
async function reload(targetPage = 0, cursor, { recoverCursor = true, liveTick = false } = {}) {
  if (expired) {
    connection();
    return;
  }
  let query;
  try {
    query = buildQuery(settings);
    attributeSearch.sync();
  } catch (error) {
    status(() => errorMessage(error), true);
    return;
  }
  clearTimeout(timer);
  controller.abort();
  controller = new AbortController();
  const { signal } = controller;
  const epoch = ++requestEpoch;
  loading = true;
  updateNavigation();
  status();
  try {
    if (refreshProjects) {
      const readable = await list('projects', undefined, signal);
      if (epoch !== requestEpoch) return;
      projects = readable;
      refreshProjects = false;
      syncControls();
    }
    const result =
      settings.mode === 'groups'
        ? await request('groups', { query, groupBy: [settings.groupField], limit: 100 }, { signal })
        : await request(
            'rows',
            { query, columns: settings.columns, sort: settings.sort, limit: pageSize, ...(cursor && { cursor }) },
            { signal },
          );
    if (epoch !== requestEpoch) return;
    if (targetPage === 0) {
      // Use the evaluated row bounds so the histogram and rows describe the same time window.
      const intervalSeconds = bucketSeconds(result.range);
      const series = await request(
        'series',
        { query: { ...query, range: result.range }, groupBy: ['level'], intervalSeconds, limit: 500 },
        { signal },
      );
      if (epoch !== requestEpoch || (liveTick && isChartSelecting())) return;
      chartSeries = { ...series, intervalSeconds };
      paintChart();
      if (series.limited) status('The chart reached its aggregation limit.');
      if (token && !projects.length)
        status('This reader has no readable projects. Ask a project administrator for a read grant.');
      cursors = [undefined];
    }
    if (settings.mode === 'groups') groups = result;
    else rows = result;
    page = targetPage;
    cursors[page] = cursor;
    paintRows();
    await discover(query, epoch, signal);
  } catch (error) {
    if (epoch !== requestEpoch) return;
    if (recoverCursor && cursor && ['cursor_expired', 'cursor_mismatch'].includes(error.code)) {
      return reload(0, undefined, { recoverCursor: false });
    }
    stopLive();
    status(() => t('{error} Refresh to retry. Displayed results may be stale.', { error: errorMessage(error) }), true);
  } finally {
    if (epoch === requestEpoch) {
      loading = false;
      updateNavigation();
      if (live) timer = setTimeout(() => reload(0, undefined, { liveTick: true }), 5000);
    }
  }
}

function applyTimeRange(period) {
  settings.period = period;
  if (typeof period !== 'string') stopLive();
  syncTimeControl();
  reload();
}
/** Immediately discard displayed events, saved identifiers and pending responses after an authorization failure. */
function discardAccess(httpStatus) {
  controller.abort();
  requestEpoch++;
  accountEpoch++;
  loading = false;
  stopLive();
  closePanel();
  el('panel-content').replaceChildren();
  expired = httpStatus === 401;
  if (expired) token = undefined;
  refreshProjects = !expired;
  resetControls([]);
  clearData();
  status(
    expired
      ? 'Your connection expired. Reconnect with a valid personal access token.'
      : 'Access denied. Refresh to load your currently authorized projects.',
    true,
  );
}

function stopLive() {
  clearTimeout(timer);
  live = false;
  updateNavigation();
}

function closePanel() {
  panelEpoch++;
  el('panel').close();
}
function panel(title, intro) {
  const epoch = ++panelEpoch;
  const header = element('div', undefined, 'dialog-header');
  const heading = element('h2', t(title));
  heading.id = 'panel-title';
  const close = button('×', closePanel, 'btn icon-btn close-button');
  close.setAttribute('aria-label', t('Close dialog'));
  header.append(heading, close);
  const body = element('div', undefined, 'dialog-body');
  if (intro) body.append(element('p', t(intro), 'dialog-intro'));
  const feedback = element('p', undefined, 'dialog-error');
  feedback.setAttribute('role', 'alert');
  feedback.hidden = true;
  body.append(feedback);
  const footer = element('div', undefined, 'dialog-footer');
  const content = el('panel-content');
  content.replaceChildren(header, body, footer);
  const dialog = el('panel');
  dialog.setAttribute('aria-label', t(title));
  if (!dialog.open) dialog.showModal();
  return { body, footer, feedback, active: () => epoch === panelEpoch && dialog.open };
}
function errorIn(view, error) {
  if (!view.active()) return;
  view.feedback.hidden = false;
  view.feedback.textContent = errorMessage(error);
}
/** Submit through a real form for keyboard access. Render errors in the same dialog and prevent duplicate submissions. */
function submit(view, title, action) {
  const form = element('form', undefined, 'dialog-form');
  view.body.append(form);
  const id = 'panel-form';
  form.id = id;
  const primary = element('button', t(title), 'button primary');
  primary.type = 'submit';
  primary.setAttribute('form', id);
  view.footer.append(primary);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (primary.disabled) return;
    primary.disabled = true;
    try {
      await action();
    } catch (error) {
      errorIn(view, error);
    } finally {
      primary.disabled = false;
    }
  });
  return form;
}
function field(form, title, input) {
  const label = element('label', undefined, 'dialog-field');
  label.append(element('span', t(title)), input);
  form.append(label);
}

function resetControls(readableProjects) {
  attributeSearch.reset();
  projects = readableProjects;
  settings = defaults();
  el('search').value = '';
  environments = [];
  fields = [...builtins];
  fieldDetails = [];
  metadataScope = undefined;
  syncControls();
}

async function changeWorkspace(credential, readableProjects) {
  stopLive();
  controller.abort();
  requestEpoch++;
  accountEpoch++;
  token = credential;
  expired = false;
  refreshProjects = false;
  resetControls(readableProjects);
  clearData();
  await reload();
}
function connection() {
  const view = panel(
    token ? 'Server connection' : 'Connect to your server',
    token
      ? 'This tab is connected to logline-server.'
      : 'Enter a personal access token with logs:read access. This tab keeps it in memory until you disconnect or reload.',
  );
  if (token || expired) {
    view.footer.append(
      button(
        t('Disconnect'),
        async () => {
          closePanel();
          await changeWorkspace(undefined, await list('projects', undefined, undefined, demoRequest));
        },
        'button primary',
      ),
    );
    if (token) return;
  }
  const input = element('input');
  input.type = 'password';
  input.placeholder = 'llpat_…';
  input.required = true;
  input.autocomplete = 'off';
  input.spellcheck = false;
  const form = submit(view, 'Connect', async () => {
    const credential = input.value.trim();
    if (!/^llpat_[A-Za-z0-9_-]{43}$/.test(credential))
      throw explorerError('Enter a logline-server personal access token beginning with llpat_.');
    const readable = await list('projects', undefined, undefined, (...args) => remoteRequest(credential, ...args));
    if (!view.active()) return;
    input.value = '';
    closePanel();
    await changeWorkspace(credential, readable);
  });
  field(form, 'Personal access token', input);
  input.focus();
}

function displaySettings() {
  const view = panel('Display settings', 'These settings apply to this browser.');
  const current = getPreferences();
  const language = element('select');
  language.id = 'preference-language';
  language.add(option('auto', t('Browser default')));
  for (const [code, name] of Object.entries(languages)) {
    const choice = option(code, name);
    choice.lang = code;
    choice.dir = code === 'ar' ? 'rtl' : 'ltr';
    language.add(choice);
  }
  language.value = current.language;
  const timeZone = element('select');
  timeZone.id = 'preference-time-zone';
  const detected = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  timeZone.add(option('auto', detected ? t('Browser default ({zone})', { zone: detected }) : t('Browser default')));
  for (const zone of supportedTimeZones()) timeZone.add(option(zone, zone));
  timeZone.value = current.timeZone;
  const form = submit(view, 'Apply', async () => {
    await setPreferences({ language: language.value, timeZone: timeZone.value });
    if (view.active()) closePanel();
    localizePage();
    syncSidebar();
    syncControls({ displayChanged: true });
    paintChart();
    paintRows();
    paintStatus();
  });
  field(form, 'Language', language);
  field(form, 'Time zone', timeZone);
  language.focus();
}

function editColumns() {
  const view = panel('Table columns', 'Choose the event fields to display.');
  const checked = new Set(settings.columns);
  const form = submit(view, 'Apply columns', () => {
    if (!checked.size || checked.size > 24) throw explorerError('Choose between 1 and 24 columns.');
    const selected = [...checked];
    if (selected.some((name) => selected.some((other) => name.startsWith(other + '.'))))
      throw explorerError('Choose a parent field or its nested fields.');
    settings.columns = selected;
    closePanel();
    reload();
  });
  const list = element('div', undefined, 'column-list');
  for (const name of new Set([...settings.columns, ...fields])) {
    const label = element('label', undefined, 'check-row');
    const checkbox = element('input');
    checkbox.type = 'checkbox';
    checkbox.checked = checked.has(name);
    checkbox.addEventListener('change', () => (checkbox.checked ? checked.add(name) : checked.delete(name)));
    label.append(checkbox, element('span', name));
    list.append(label);
  }
  form.append(list);
}

function saveView() {
  const view = panel(
    'Save current view',
    token
      ? 'Save these filters and columns to your private views.'
      : 'Demo views are available in this tab until you reload.',
  );
  const input = element('input');
  input.type = 'text';
  input.required = true;
  input.placeholder = t('e.g. Checkout errors');
  const form = submit(view, 'Save view', async () => {
    const name = input.value.trim();
    if (!name) throw explorerError('Enter a name for the view.');
    const definition = {
      schemaVersion: 1,
      query: buildQuery(settings),
      columns: settings.columns,
      sort: settings.sort,
      visualization: { mode: settings.mode, ...(settings.mode === 'groups' && { groupBy: [settings.groupField] }) },
    };
    await request('views', { name, visibility: 'private', definition });
    if (!view.active()) return;
    closePanel();
    status('View saved.');
  });
  field(form, 'View name', input);
  input.focus();
}

async function savedViews() {
  const view = panel('Saved views', 'Open a saved query in this workspace.');
  try {
    const items = await list('views');
    if (!view.active()) return;
    if (!items.length)
      view.body.append(element('p', t('No saved views yet. Use Save view to keep your current query.')));
    for (const item of items) {
      view.body.append(
        button(
          item.name,
          async () => {
            try {
              const { item: latest } = await request('views/' + encodeURIComponent(item.viewId));
              if (!view.active()) return;
              const restored = restoreView(latest.definition);
              settings = { ...settings, ...restored, columns: restored.columns ?? [...defaultColumns] };
              el('search').value = settings.search;
              stopLive();
              syncControls();
              closePanel();
              reload();
            } catch (error) {
              errorIn(view, error);
            }
          },
          'view-item',
        ),
      );
    }
  } catch (error) {
    errorIn(view, error);
  }
}

function exportResults() {
  const grouped = settings.mode === 'groups';
  const view = panel('Export results', 'Download up to 1,000 matching records or 1 MiB for the current query.');
  const format = element('select');
  format.add(option('csv', t('CSV · displayed columns')));
  format.add(option('jsonl', t(grouped ? 'JSON Lines · aggregate values' : 'JSON Lines · full events')));
  const form = submit(view, 'Download', async () => {
    const body = {
      query: buildQuery(settings),
      mode: settings.mode,
      format: format.value,
      byteLimit: 1048576,
      limit: 1000,
    };
    if (grouped) body.groupBy = [settings.groupField];
    else {
      body.sort = settings.sort;
      if (format.value === 'csv') body.columns = settings.columns;
    }
    const result = await request('export', body);
    if (!view.active()) return;
    const type = result.format === 'csv' ? 'text/csv;charset=utf-8' : 'application/x-ndjson';
    const url = URL.createObjectURL(new Blob([result.data], { type }));
    const link = element('a');
    link.href = url;
    link.download = 'logline-' + settings.mode + '.' + result.format;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    closePanel();
    const { rowCount, limited, limitReason } = result;
    status(() => {
      const count = formatNumber(rowCount);
      if (!limited) return t('Exported {count} records.', { count });
      return t(
        limitReason === 'bytes'
          ? 'Exported {count} records. The export reached the size limit.'
          : 'Exported {count} records. The export reached the row limit.',
        { count },
      );
    });
  });
  field(form, 'File format', format);
}

function canFilter(name, value) {
  return narrowSearch(settings, name, value) !== undefined;
}

/** Switch to matching records only after the new predicate fits the current query. */
function showMatchingRows(name, value) {
  const search = narrowSearch(settings, name, value);
  if (search === undefined) return;
  settings.search = search;
  settings.mode = 'rows';
  el('search').value = search;
  syncControls();
  closePanel();
  reload();
}

async function openDetail(identity) {
  const view = panel('Log details');
  view.body.append(element('p', t('Loading event…')));
  try {
    const { item } = await request('detail', identity);
    if (!view.active()) return;
    renderDetail(item, {
      onBack: closePanel,
      canFilter,
      onFilter: showMatchingRows,
      canAddColumn: (name) => canAddColumn(settings.columns, name),
      onAddColumn: (name) => {
        if (!canAddColumn(settings.columns, name)) return;
        settings.columns = [...settings.columns, name];
        closePanel();
        reload();
      },
      onGroup: (name) => {
        if (!validField(name)) return;
        settings.groupField = name;
        settings.mode = 'groups';
        stopLive();
        syncControls();
        closePanel();
        reload();
      },
      onContext: async (mode) => {
        const epoch = ++panelEpoch;
        try {
          const result = await request('context', { ...identity, mode, limit: 25 });
          if (epoch !== panelEpoch || !el('panel').open) return;
          renderContext(result.items, openDetail, result.limited);
        } catch (error) {
          if (epoch === panelEpoch && el('panel').open) el('detail-context').textContent = errorMessage(error);
        }
      },
    });
  } catch (error) {
    errorIn(view, error);
  }
}

el('period').addEventListener('change', (event) => {
  const preset = event.currentTarget.value;
  if (preset !== 'custom') applyTimeRange(preset);
});
for (const key of ['project', 'environment', 'severity']) {
  el(key).addEventListener('change', () => {
    settings[key] = el(key).value;
    if (key === 'project') {
      settings.environment = '';
      el('environment').value = '';
    }
    reload();
  });
}
el('previous').addEventListener('click', () => reload(page - 1, cursors[page - 1]));
el('next').addEventListener('click', () => {
  stopLive();
  reload(page + 1, rows.nextCursor);
});
el('refresh').addEventListener('click', () => {
  metadataExpiresAt = 0;
  attributeSearch.invalidate();
  reload();
});
el('live').addEventListener('click', () => {
  if (live) stopLive();
  else {
    live = true;
    reload(0, undefined, { liveTick: true });
  }
});
el('group-field').addEventListener('change', () => {
  settings.groupField = el('group-field').value;
  reload();
});
for (const [id, mode] of [
  ['mode-logs', 'rows'],
  ['mode-groups', 'groups'],
]) {
  el(id).addEventListener('click', () => {
    if (settings.mode === mode) return;
    settings.mode = mode;
    stopLive();
    syncControls();
    reload();
  });
}
el('preferences').addEventListener('click', displaySettings);
el('connection').addEventListener('click', connection);
el('columns').addEventListener('click', editColumns);
el('save-view').addEventListener('click', saveView);
el('saved-views').addEventListener('click', savedViews);
el('export').addEventListener('click', exportResults);
el('panel').addEventListener('click', (event) => {
  if (event.target === el('panel') || event.target.closest('[data-close]')) closePanel();
});
el('panel').addEventListener('close', () => {
  if (!el('panel').open) el('panel-content').replaceChildren();
});

async function start() {
  localizePage();
  syncSidebar();
  const epoch = accountEpoch;
  try {
    const items = await list('projects');
    if (epoch !== accountEpoch) return;
    projects = items;
    syncControls();
    await reload();
  } catch (error) {
    if (epoch === accountEpoch) status(() => errorMessage(error), true);
  }
}
start();
