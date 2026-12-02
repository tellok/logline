import { catalogPath, languages } from './languages.js';

const storageKey = 'logline.explorer.preferences';
const missing = '—';
const date = { month: 'short', day: 'numeric' };
const fullDate = { year: 'numeric', ...date };
const minute = { hour: '2-digit', minute: '2-digit' };
const second = { ...minute, second: '2-digit' };
const clocks = { minute, second, millisecond: { ...second, fractionalSecondDigits: 3 } };
const fullTimestamp = { ...fullDate, ...clocks.millisecond, timeZoneName: 'longOffset' };
const dates = new Map();
let numbers, locale, zone, localZone, messages;
let lastChange = 0;

function readPreferences() {
  try {
    return JSON.parse(globalThis.window?.localStorage?.getItem(storageKey) ?? '{}');
  } catch {
    return {};
  }
}

function normalizeLanguage(value) {
  return typeof value === 'string' && Object.hasOwn(languages, value) ? value : 'auto';
}

function normalizeZone(value) {
  // Intl also accepts numeric offsets on some platforms. The picker stores named IANA zones.
  if (typeof value !== 'string' || value === 'auto' || !/^[a-z][a-z0-9_+./-]{0,254}$/i.test(value)) return 'auto';
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return value;
  } catch {
    return 'auto';
  }
}

function browserLanguage() {
  const navigator = globalThis.window?.navigator ?? globalThis.navigator;
  for (const language of [...(navigator?.languages ?? []), navigator?.language]) {
    if (typeof language !== 'string') continue;
    try {
      const candidate = new Intl.Locale(language);
      if (candidate.language === 'zh') return candidate.maximize().script === 'Hant' ? 'zh-TW' : 'zh-CN';
      if (Object.hasOwn(languages, candidate.language)) return candidate.language;
    } catch {
      // Ignore malformed browser language tags and continue through the preference order.
    }
  }
  return 'en';
}

const saved = readPreferences();
const preferences = { language: normalizeLanguage(saved?.language), timeZone: normalizeZone(saved?.timeZone) };

function languageFor(selection) {
  return selection === 'auto' ? browserLanguage() : selection;
}

async function loadMessages(code) {
  const path = catalogPath(code);
  return path ? (await import('./' + path)).default : undefined;
}

function resolvePreferences(nextLocale) {
  localZone = new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const nextZone = preferences.timeZone === 'auto' ? localZone : preferences.timeZone;
  if (nextLocale !== locale || nextZone !== zone) {
    locale = nextLocale;
    zone = nextZone;
    dates.clear();
    numbers = new Intl.NumberFormat(locale);
  }
}
const initialLocale = languageFor(preferences.language);
try {
  messages = await loadMessages(initialLocale);
  resolvePreferences(initialLocale);
} catch {
  // Keep the stored choice so a later visit can retry a temporarily unavailable catalog.
  resolvePreferences('en');
}

/** Return the saved choices, including "auto", independently of their resolved display values. */
export function getPreferences() {
  return { ...preferences };
}

export function getLocale() {
  return locale;
}

export function getTimeZone() {
  return zone;
}

/** Apply either or both preferences for the session. Storage failures leave the session choice usable. */
export async function setPreferences(update = {}) {
  if (!update || typeof update !== 'object') return getPreferences();
  const change = ++lastChange;
  const language = Object.hasOwn(update, 'language') ? normalizeLanguage(update.language) : preferences.language;
  const timeZone = Object.hasOwn(update, 'timeZone') ? normalizeZone(update.timeZone) : preferences.timeZone;
  const nextLocale = languageFor(language);
  const nextMessages = nextLocale === locale ? messages : await loadMessages(nextLocale);
  if (change !== lastChange) return getPreferences();
  Object.assign(preferences, { language, timeZone });
  messages = nextMessages;
  resolvePreferences(nextLocale);
  try {
    globalThis.window?.localStorage?.setItem(storageKey, JSON.stringify(preferences));
  } catch {
    // Storage may be blocked, read-only or full.
  }
  return getPreferences();
}

const availableZones = Intl.supportedValuesOf?.('timeZone') ?? ['America/New_York', 'Asia/Shanghai', 'Europe/London'];

/** Include UTC and accepted aliases even when the runtime lists only primary zone names. */
export function supportedTimeZones() {
  const all = new Set([...availableZones, localZone, zone]);
  all.delete('UTC');
  return ['UTC', ...[...all].sort()];
}

/** Translate interface text, inserting named parameters literally after dictionary lookup. */
export function t(key, params = {}) {
  const text = messages && Object.hasOwn(messages, key) ? messages[key] : key;
  return text.replace(/\{(\w+)\}/g, (original, name) =>
    params && Object.hasOwn(params, name) ? String(params[name]) : original,
  );
}

function timestamp(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return new Date(value).getTime();
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

function formatter(key, options) {
  if (!dates.has(key))
    dates.set(key, new Intl.DateTimeFormat(locale, { timeZone: zone, hourCycle: 'h23', ...options }));
  return dates.get(key);
}

function formatInstant(value, key, options) {
  const instant = timestamp(value);
  return Number.isFinite(instant) ? formatter(key, options).format(instant) : missing;
}

/** Render local 24-hour clock time at minute, second or millisecond precision. */
export function formatTime(instant, precision = 'minute') {
  const key = Object.hasOwn(clocks, precision) ? precision : 'minute';
  return formatInstant(instant, key, clocks[key]);
}

export function formatDate(instant) {
  return formatInstant(instant, 'date', date);
}

/** Include the numeric UTC offset so repeated local times at the end of daylight saving remain distinct. */
export function formatDateTime(instant) {
  return formatInstant(instant, 'full', fullTimestamp);
}

export function sameDay(a, b) {
  const start = timestamp(a),
    end = timestamp(b);
  const day = formatter('day', { year: 'numeric', month: 'numeric', day: 'numeric' });
  return Number.isFinite(start) && Number.isFinite(end) && day.format(start) === day.format(end);
}

function offset(instant) {
  const parts = formatter('offset', { hour: '2-digit', timeZoneName: 'longOffset' }).formatToParts(instant);
  return parts.find((part) => part.type === 'timeZoneName').value;
}

/** Summarize an absolute selection without changing its instants or hiding a clock change. */
export function formatRange(a, b) {
  const start = timestamp(a),
    end = timestamp(b);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return missing;
  const precision = start % 1000 || end % 1000 ? 'millisecond' : start % 60000 || end % 60000 ? 'second' : 'minute';
  const options = { ...fullDate, ...clocks[precision] };
  if (offset(start) !== offset(end)) {
    // Intl.formatRange may collapse two distinct instants when their wall times match.
    const withOffset = formatter('range-offset-' + precision, { ...options, timeZoneName: 'longOffset' });
    return withOffset.format(start) + ' – ' + withOffset.format(end) + ' ' + zone;
  }
  return formatter('range-' + precision, options).formatRange(start, end) + ' ' + zone;
}

export function formatNumber(value) {
  return typeof value === 'bigint' || Number.isFinite(value) ? numbers.format(value) : missing;
}
