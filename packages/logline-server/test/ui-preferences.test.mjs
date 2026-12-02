import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogPath, languages as supportedLanguages } from '../src/ui/languages.js';
import { zhStrings } from '../src/ui/zh-CN.js';

let instance = 0;
const load = () => import('../src/ui/preferences.js?test=' + ++instance);
const defaultZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Every import simulates a new page. The same browser's storage survives a reload. */
function browser(t, languages, storage) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { navigator: { languages, language: languages[0] }, localStorage: storage },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else delete globalThis.window;
  });
}

test('automatic choices work without a browser or storage', async () => {
  const prefs = await load();
  assert.deepEqual(prefs.getPreferences(), { language: 'auto', timeZone: 'auto' });
  assert.equal(prefs.getTimeZone(), defaultZone());
  assert.ok(Object.hasOwn(supportedLanguages, prefs.getLocale()));
});

test('automatic language uses the first supported browser preference and falls back to English', async (t) => {
  const languages = ['not_a_tag', 'is-IS', 'zh-Hans-SG', 'en'];
  browser(t, languages);
  const prefs = await load();
  assert.equal(prefs.getLocale(), 'zh-CN');
  assert.equal(prefs.t('Logs'), '日志');
  assert.equal(prefs.t('unknown {name}', { name: '$& {other}' }), 'unknown $& {other}');
  assert.equal(prefs.t('constructor'), 'constructor');
  languages.splice(0, Infinity, 'en-AU', 'zh-CN');
  assert.equal((await load()).getLocale(), 'en');
  languages.splice(0, Infinity, 'is', 'fi');
  window.navigator.language = 'fi';
  assert.equal((await load()).getLocale(), 'en');
  for (const [region, expected] of [
    ['pt-BR', 'pt'],
    ['zh-HK', 'zh-TW'],
    ['zh-Hans-TW', 'zh-CN'],
    ['ja-JP', 'ja'],
    ['ar-EG', 'ar'],
  ]) {
    languages.splice(0, Infinity, 'is', region, 'en');
    assert.equal((await load()).getLocale(), expected);
  }
  // The primary language is used even if the browser supplies an empty preference list.
  languages.length = 0;
  window.navigator.language = 'zh';
  assert.equal((await load()).getLocale(), 'zh-CN');
});

test('selection persists independently of browser defaults, tolerating aliases and partial updates', async (t) => {
  const values = new Map();
  browser(t, ['zh-CN'], { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) });
  const prefs = await load();
  await prefs.setPreferences({ timeZone: 'US/Eastern' });
  await prefs.setPreferences({ language: 'en', extra: 'ignored' });
  const saved = prefs.getPreferences();
  assert.deepEqual(saved, { language: 'en', timeZone: 'US/Eastern' });
  assert.deepEqual(JSON.parse(values.get('logline.explorer.preferences')), saved);
  saved.timeZone = 'UTC';
  assert.equal(prefs.getTimeZone(), 'US/Eastern');
  const zones = prefs.supportedTimeZones();
  assert.equal(zones[0], 'UTC');
  assert.ok(zones.includes(defaultZone()) && zones.includes('US/Eastern') && zones.includes('Asia/Shanghai'));
  assert.equal(new Set(zones).size, zones.length);
  const reloaded = await load();
  assert.deepEqual(reloaded.getPreferences(), { language: 'en', timeZone: 'US/Eastern' });
  await reloaded.setPreferences({ language: 'auto' });
  assert.equal(reloaded.getLocale(), 'zh-CN');
  assert.equal(reloaded.getTimeZone(), 'US/Eastern');
  await reloaded.setPreferences({ timeZone: 'auto' });
  assert.equal(reloaded.getTimeZone(), defaultZone());
  assert.equal((await load()).getPreferences().timeZone, 'auto');
});

test('invalid or inaccessible storage leaves other valid selections and session overrides usable', async (t) => {
  let data = '{';
  browser(t, ['en'], { getItem: () => data });
  assert.deepEqual((await load()).getPreferences(), { language: 'auto', timeZone: 'auto' });
  data = JSON.stringify({ language: 'is', timeZone: 'Asia/Kathmandu' });
  assert.deepEqual((await load()).getPreferences(), { language: 'auto', timeZone: 'Asia/Kathmandu' });
  data = JSON.stringify({ language: 'zh-CN', timeZone: 'Not/A_Zone' });
  const invalid = await load();
  assert.deepEqual(invalid.getPreferences(), { language: 'zh-CN', timeZone: 'auto' });
  assert.equal((await invalid.setPreferences({ timeZone: '+12:00' })).timeZone, 'auto');
  Object.defineProperty(window, 'localStorage', {
    get() {
      throw new Error('Storage blocked');
    },
  });
  const blocked = await load();
  await blocked.setPreferences({ language: 'zh-CN', timeZone: 'UTC' });
  assert.equal(blocked.t('Logs'), '日志');
  assert.equal(blocked.getTimeZone(), 'UTC');
});

test('local midnight, calendar dates, numeric offsets and all three clock precisions follow the selection', async () => {
  const p = await load();
  await p.setPreferences({ language: 'en', timeZone: 'Asia/Kathmandu' });
  const before = '2025-12-31T18:14:59.999Z';
  const midnight = new Date('2025-12-31T18:15:00.000Z');
  assert.equal(p.formatTime(before), '23:59');
  assert.equal(p.formatTime(before, 'second'), '23:59:59');
  assert.equal(p.formatTime(midnight, 'millisecond'), '00:00:00.000');
  assert.equal(p.sameDay(before, midnight), false);
  assert.equal(p.sameDay(midnight, +midnight + 1), true);
  assert.match(p.formatDate(midnight), /Jan 1/);
  assert.match(p.formatDateTime(midnight), /2026/);
  assert.match(p.formatDateTime(midnight), /GMT\+05:45/);
  await p.setPreferences({ timeZone: 'UTC', language: 'zh-CN' });
  assert.equal(p.formatTime(midnight, 'millisecond'), '18:15:00.000');
  assert.equal(p.sameDay(before, midnight), true);
  assert.equal(p.formatTime(0), '00:00');
  assert.equal(
    p.formatDate(midnight),
    new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', day: 'numeric', month: 'short' }).format(midnight),
  );
  assert.equal(p.formatNumber(1234567), '1,234,567');
});

test('ranges disambiguate repeated daylight-saving times and preserve subsecond selections', async () => {
  const p = await load();
  await p.setPreferences({ language: 'en', timeZone: 'America/New_York' });
  const early = '2026-11-01T05:30:00.125Z';
  const late = '2026-11-01T06:30:00.125Z';
  assert.equal(p.formatTime(early), p.formatTime(late));
  assert.match(p.formatDateTime(early), /01:30:00\.125.*GMT-04:00/);
  assert.match(p.formatDateTime(late), /01:30:00\.125.*GMT-05:00/);
  const repeated = p.formatRange(early, late);
  assert.match(repeated, /GMT-04:00/);
  assert.match(repeated, /GMT-05:00/);
  assert.ok(repeated.includes('America/New_York'));
  const subsecond = p.formatRange(Date.parse(early), Date.parse(early) + 1);
  assert.match(subsecond, /\.125/);
  assert.match(subsecond, /\.126/);
  assert.equal(p.formatTime('2026-03-08T06:59:59Z'), '01:59');
  assert.equal(p.formatTime('2026-03-08T07:00:00Z'), '03:00');
});

test('formatters are reused across rows and re-created for a different effective zone', async (t) => {
  const original = Intl.DateTimeFormat;
  const constructor = t.mock.method(Intl, 'DateTimeFormat', function (...args) {
    return new original(...args);
  });
  const p = await load();
  await p.setPreferences({ language: 'en', timeZone: 'UTC' });
  const first = p.formatDateTime(0);
  const initial = constructor.mock.callCount();
  for (let i = 1; i < 20; i++) p.formatDateTime(i);
  assert.equal(constructor.mock.callCount(), initial);
  await p.setPreferences({ timeZone: 'Pacific/Auckland' });
  assert.notEqual(p.formatDateTime(0), first);
  const updated = constructor.mock.callCount();
  p.formatDateTime(1);
  assert.equal(constructor.mock.callCount(), updated);
});

test('missing, invalid and reversed inputs render defensively', async () => {
  const p = await load();
  for (const invalid of [null, undefined, {}, '', 'invalid', NaN, Infinity, 9e15, new Date(NaN)]) {
    assert.equal(p.formatTime(invalid), '—');
    assert.equal(p.formatDate(invalid), '—');
    assert.equal(p.formatDateTime(invalid), '—');
    assert.equal(p.sameDay(invalid, 0), false);
    assert.equal(p.formatRange(0, invalid), '—');
  }
  assert.equal(p.formatNumber(null), '—');
  assert.equal(p.formatRange(1000, 0), '—');
});

test('each selectable language has complete messages, preserves interpolation and survives reload', async (t) => {
  const values = new Map();
  browser(t, ['en'], { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) });
  const prefs = await load();
  const keys = Object.keys(zhStrings).sort();
  const placeholders = (text) => (text.match(/\{\w+\}/g) ?? []).sort();
  const codes = Object.keys(supportedLanguages);
  assert.equal(new Set(codes.map((code) => new Intl.Locale(code).language)).size, 18);
  assert.ok(codes.includes('zh-CN') && codes.includes('zh-TW'));
  for (const code of codes) {
    await prefs.setPreferences({ language: code, timeZone: 'UTC' });
    assert.equal(prefs.getLocale(), code);
    assert.equal((await load()).getLocale(), code);
    if (code === 'en') continue;
    const { default: messages } = await import('../src/ui/' + catalogPath(code));
    assert.deepEqual(Object.keys(messages).sort(), keys, code);
    for (const key of keys) {
      assert.ok(typeof messages[key] === 'string' && messages[key].trim(), code + ' / ' + key);
      assert.deepEqual(placeholders(messages[key]), placeholders(key), code + ' / ' + key);
    }
    assert.equal(prefs.t('Log explorer'), messages['Log explorer']);
    assert.ok(prefs.t('Actions for {field}', { field: 'tags.myField' }).includes('tags.myField'));
  }
});

test('a slower language change cannot replace a later choice', async (t) => {
  browser(t, ['en']);
  const prefs = await load();
  await Promise.all([
    prefs.setPreferences({ language: 'ar', timeZone: 'Asia/Riyadh' }),
    prefs.setPreferences({ language: 'en', timeZone: 'UTC' }),
  ]);
  assert.deepEqual(prefs.getPreferences(), { language: 'en', timeZone: 'UTC' });
  assert.equal(prefs.getLocale(), 'en');
  assert.equal(prefs.t('Logs'), 'Logs');
});
