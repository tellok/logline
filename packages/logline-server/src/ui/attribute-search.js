import { validAttributeValue, validField } from './explorer-model.js';
import { formatDateTime, formatNumber, getLocale, getTimeZone, t } from './preferences.js';

const cacheLifetime = 15_000;
const cacheSize = 12;
const fieldLimit = 50;

function node(tag, text, className) {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  if (className) result.className = className;
  return result;
}

function action(text, className, handle) {
  const result = node('button', text, className);
  result.type = 'button';
  result.addEventListener('click', handle);
  return result;
}

// Quote ambiguous strings so a string "1" is distinguishable from the number 1.
function valueLabel(field, value) {
  if (field === 'timestamp' && typeof value === 'number' && Number.isFinite(new Date(value).getTime())) {
    return formatDateTime(value);
  }
  if (
    typeof value === 'string' &&
    (!value || value.trim() !== value || /^["[{]|^(?:true|false|null)$/.test(value) || Number.isFinite(Number(value)))
  )
    return JSON.stringify(value);
  return String(value);
}

function manualValue(field, text, types) {
  const raw = text.trim();
  if (!raw) return undefined;
  let value = raw;
  if (raw.startsWith('"')) {
    try {
      value = JSON.parse(raw);
    } catch {
      return undefined;
    }
  } else if (!field.startsWith('tags.') && (types.length !== 1 || types[0] !== 'string')) {
    try {
      value = JSON.parse(raw);
    } catch {
      /* Plain text is a string. */
    }
  }
  return validAttributeValue(field, value) ? value : undefined;
}

/** Own the search draft and popup. Call sync after a query or field change and reset on any access change. */
export function createAttributeSearch({ getFields, getFilters, getSearch, getQuery, request, onApply, onSearch }) {
  const input = document.getElementById('search');
  const form = document.getElementById('search-form');
  const chips = document.getElementById('attribute-chips');
  const popup = document.getElementById('attribute-popup');
  const root = form.closest('.attribute-search');
  const activePrefix = node('span', undefined, 'picker-active-field');
  const activeKey = node('span', undefined, 'chip-key');
  const activeOperator = node('span', t('is'), 'chip-operator');
  activePrefix.append(activeKey, ' ', activeOperator);
  activePrefix.hidden = true;
  activePrefix.setAttribute('aria-hidden', 'true');
  input.before(activePrefix);
  const cache = new Map();
  let field;
  let draft = '';
  let fromFieldList = false;
  let selected = new Set();
  let response;
  let failure = '';
  let queryKey;
  let pending;
  let chipKey;
  let fieldKey;
  let suppressOpen = false;
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-haspopup', 'dialog');
  input.setAttribute('aria-controls', popup.id);
  input.setAttribute('aria-expanded', 'false');
  popup.setAttribute('role', 'dialog');

  function focusInput() {
    suppressOpen = true;
    input.focus({ preventScroll: true });
    suppressOpen = false;
  }
  function abort() {
    pending?.abort();
    pending = undefined;
    queryKey = undefined;
  }
  function showEditingField(name) {
    activePrefix.hidden = !name;
    activeKey.textContent = name ?? '';
    for (const chip of chips.children) chip.hidden = chip.dataset.field === name;
  }
  function labelInput() {
    input.placeholder = field ? t('Find or enter a value…') : t('Search messages or attributes…');
    input.setAttribute('aria-label', field ? t('Find or enter a value for {field}', { field }) : t('Search logs'));
    activeOperator.textContent = t('is');
  }
  function close(focus = false) {
    abort();
    if (field) input.value = draft;
    field = undefined;
    showEditingField();
    selected = new Set();
    response = undefined;
    failure = '';
    fieldKey = undefined;
    popup.hidden = true;
    popup.replaceChildren();
    labelInput();
    input.setAttribute('aria-expanded', 'false');
    if (focus) focusInput();
  }
  function show() {
    popup.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    popup.setAttribute('aria-label', field ? t('Choose values for {field}', { field }) : t('Choose a log attribute'));
  }
  function replacePopup(...content) {
    const active = document.activeElement;
    const restore = popup.contains(active);
    const key = active?.dataset.pickerKey;
    popup.replaceChildren(...content);
    if (!restore) return;
    const target = [...popup.querySelectorAll('[data-picker-key]')].find((item) => item.dataset.pickerKey === key);
    if (target && !target.disabled) target.focus({ preventScroll: true });
    else focusInput();
  }
  function apply(values) {
    const next = getFilters().filter((item) => item.field !== field);
    const entry = getFilters().findIndex((item) => item.field === field);
    if (values.length) next.splice(entry < 0 ? next.length : entry, 0, { field, values });
    try {
      onApply(next);
      if (fromFieldList) draft = getSearch();
      close(true);
      renderChips();
    } catch (error) {
      failure = error;
      renderValues();
      focusInput();
    }
  }
  function renderChips() {
    const filters = getFilters();
    const key = JSON.stringify([getLocale(), getTimeZone(), filters]);
    if (key === chipKey) return;
    chipKey = key;
    chips.replaceChildren(
      ...filters.map(({ field: name, values }) => {
        const chip = node('span', undefined, 'filter-chip');
        chip.dataset.field = name;
        chip.hidden = name === field;
        const labels = values.map((value) => valueLabel(name, value)).join(', ');
        const edit = action(undefined, 'chip-edit', () => openField(name));
        edit.append(
          node('span', name, 'chip-key'),
          ' ',
          node('span', t('is'), 'chip-operator'),
          ' ',
          node('span', labels, 'chip-values'),
        );
        edit.title = t('{field} is {values}', { field: name, values: labels });
        edit.setAttribute('aria-label', t('Edit filter {field}: {values}', { field: name, values: labels }));
        const remove = action('×', 'chip-remove', () => {
          close();
          onApply(getFilters().filter((filter) => filter.field !== name));
          renderChips();
          focusInput();
        });
        remove.setAttribute('aria-label', t('Remove filter {field}', { field: name }));
        chip.append(edit, remove);
        return chip;
      }),
    );
  }
  function renderFields() {
    const typed = input.value === getSearch() ? '' : input.value.trim();
    const needle = typed.toLowerCase();
    const fields = getFields();
    const exact = fields.find(({ name }) => name === typed);
    const manual = !exact && validField(typed);
    const matches = fields.filter((item) => item !== exact && item.name.toLowerCase().includes(needle));
    const capacity = fieldLimit - (exact || manual ? 1 : 0);
    const visible = matches.slice(0, capacity);
    if (exact) visible.unshift(exact);
    if (manual) visible.push({ name: typed, types: [] });
    const truncated = matches.length > capacity;
    const key = JSON.stringify([getLocale(), visible, truncated]);
    if (fieldKey === key && !popup.hidden) return;
    fieldKey = key;
    show();
    const list = node('div', undefined, 'picker-list');
    for (const { name, types } of visible) {
      const option = action(undefined, 'picker-field', () => openField(name, true));
      option.dataset.pickerKey = name;
      option.append(node('span', name), node('span', types.map((type) => t(type)).join(' / '), 'picker-type'));
      list.append(option);
    }
    if (truncated)
      list.append(
        node(
          'p',
          t('Showing {count} attributes. Keep typing to narrow the list.', { count: formatNumber(fieldLimit) }),
          'picker-message',
        ),
      );
    if (!visible.length)
      list.append(node('p', t('No matching attributes. Press Enter to search logs.'), 'picker-message'));
    replacePopup(node('div', t('Attributes'), 'picker-heading'), list);
  }
  function openField(name, fromList = false) {
    if (field === name && !popup.hidden) {
      focusInput();
      return;
    }
    abort();
    if (!field) draft = input.value;
    field = name;
    fromFieldList = fromList;
    showEditingField(name);
    selected = new Set(getFilters().find((item) => item.field === field)?.values);
    input.value = '';
    labelInput();
    show();
    focusInput();
    loadValues();
  }
  function back() {
    close();
    renderFields();
    focusInput();
  }
  function renderValues() {
    const previousScroll = popup.querySelector('.picker-list')?.scrollTop ?? 0;
    const heading = node('div', undefined, 'picker-heading');
    const goBack = action('←', 'picker-back', back);
    goBack.dataset.pickerKey = 'back';
    goBack.setAttribute('aria-label', t('Back to attributes'));
    heading.append(goBack, node('span', field));
    const list = node('div', undefined, 'picker-list');
    const footer = node('div', undefined, 'picker-footer');
    const active = getFilters().find((item) => item.field === field);
    const applyButton = action(t('Apply'), 'picker-apply', () => apply([...selected]));
    applyButton.dataset.pickerKey = 'apply';
    const updateButton = () => {
      applyButton.disabled = !selected.size && !active;
    };
    const addOption = (value, count, text, manual = false) => {
      const row = node('div', undefined, 'picker-value');
      const checkbox = node('input', undefined, 'picker-check');
      checkbox.dataset.pickerKey = 'check:' + JSON.stringify(value);
      checkbox.type = 'checkbox';
      checkbox.checked = selected.has(value);
      checkbox.setAttribute('aria-label', t('Select {value}', { value: text }));
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.add(value);
        else selected.delete(value);
        updateButton();
      });
      const quick = action(manual ? t('Use {value}', { value: text }) : text, 'picker-value-label', () =>
        apply([value]),
      );
      quick.dataset.pickerKey = 'quick:' + JSON.stringify(value);
      quick.title = text;
      row.append(checkbox, quick);
      if (count !== undefined) {
        const hits = node('span', formatNumber(count), 'picker-count');
        hits.title = t('{count} matching sample events', { count: formatNumber(count) });
        row.append(hits);
      }
      list.append(row);
    };
    const needle = input.value.trim().toLowerCase();
    const options = new Map((response?.items ?? []).map(({ value, count }) => [value, count]));
    for (const value of selected) if (!options.has(value)) options.set(value, undefined);
    const entered = manualValue(field, input.value, getFields().find((item) => item.name === field)?.types ?? []);
    for (const [value, count] of options) {
      const text = valueLabel(field, value);
      if (
        !needle ||
        value === entered ||
        text.toLowerCase().includes(needle) ||
        (field === 'timestamp' && String(value).includes(needle))
      ) {
        addOption(value, count, text);
      }
    }
    if (entered !== undefined && !options.has(entered)) addOption(entered, undefined, valueLabel(field, entered), true);
    if (!list.childElementCount) {
      const message = pending
        ? 'Loading values…'
        : needle
          ? 'No matching values.'
          : 'No values found. Enter a value to filter.';
      list.append(node('p', t(message), 'picker-message'));
    }
    if (failure) {
      const error = node(
        'p',
        failure.messageKey ? t(failure.messageKey, failure.messageParams) : failure.message,
        'picker-message',
      );
      error.setAttribute('role', 'alert');
      list.append(error);
    }
    if (response) {
      let note = t(response.sampled ? 'Counts in the latest 500 scoped logs.' : 'Counts in matching logs.');
      if (response.limited) note += ' ' + t('Showing the top 50 values.');
      footer.append(node('span', note, 'picker-message'));
    }
    updateButton();
    footer.append(applyButton);
    replacePopup(heading, list, footer);
    list.scrollTop = previousScroll;
  }
  function loadValues() {
    const query = getQuery(field);
    const key = JSON.stringify([field, query]);
    if (key === queryKey) return;
    abort();
    queryKey = key;
    failure = '';
    const cached = cache.get(key);
    response = cached?.expires > Date.now() ? cached.result : undefined;
    if (response) {
      renderValues();
      return;
    }
    const controller = new AbortController();
    pending = controller;
    renderValues();
    request('values', { query, field, limit: 50 }, { signal: controller.signal })
      .then((result) => {
        if (pending !== controller) return;
        cache.delete(key);
        cache.set(key, { result, expires: Date.now() + cacheLifetime });
        if (cache.size > cacheSize) cache.delete(cache.keys().next().value);
        response = result;
      })
      .catch((error) => {
        if (pending === controller) failure = error;
      })
      .finally(() => {
        if (pending !== controller) return;
        pending = undefined;
        renderValues();
      });
  }
  function openFields() {
    if (!suppressOpen && !field) renderFields();
  }
  input.addEventListener('focus', openFields);
  input.addEventListener('click', openFields);
  input.addEventListener('input', () => (field ? renderValues() : renderFields()));
  form.addEventListener('click', (event) => {
    if (!event.target.closest('button,input')) input.focus();
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (field) {
      const typed = manualValue(field, input.value, getFields().find((item) => item.name === field)?.types ?? []);
      if (typed !== undefined) apply([typed]);
      else if (!input.value.trim() && selected.size) apply([...selected]);
      return;
    }
    close();
    onSearch(input.value);
  });
  input.addEventListener('search', () => {
    if (!field && !input.value && getSearch()) form.requestSubmit();
  });
  root.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape' && !popup.hidden) {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    if (popup.hidden) openFields();
    const options = [...popup.querySelectorAll('.picker-field,.picker-value-label')];
    if (!options.length) return;
    event.preventDefault();
    const current = event.target.closest('.picker-value')?.querySelector('.picker-value-label') ?? event.target;
    const index = options.indexOf(current);
    if (event.key === 'ArrowUp' && index <= 0) focusInput();
    else options[Math.min(options.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1))]?.focus();
  });
  // On macOS a pointer click on a native checkbox can focus the surrounding
  // main landmark. Keep focus on the chosen control until its click completes.
  root.addEventListener('mousedown', (event) => {
    const control = event.target.closest('button,input[type="checkbox"]');
    if (event.button === 0 && control && !control.disabled) {
      event.preventDefault();
      control.focus({ preventScroll: true });
    }
  });
  function dismissOutside(event) {
    if (!popup.hidden && !root.contains(event.target)) close();
  }
  document.addEventListener('pointerdown', dismissOutside);
  document.addEventListener('focusin', dismissOutside);
  window.addEventListener('blur', () => close());
  return {
    close,
    localize() {
      labelInput();
      renderChips();
      if (popup.hidden) return;
      show();
      if (field) renderValues();
      else renderFields();
    },
    invalidate() {
      abort();
      cache.clear();
      response = undefined;
      failure = '';
      if (field) renderValues();
    },
    sync() {
      renderChips();
      if (popup.hidden) return;
      if (field) loadValues();
      else renderFields();
    },
    reset() {
      close();
      cache.clear();
      chipKey = undefined;
      chips.replaceChildren();
    },
  };
}
