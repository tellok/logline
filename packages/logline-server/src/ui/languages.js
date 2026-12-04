// Native names keep the picker usable even when the current interface language is unfamiliar.
export const languages = Object.freeze({
  en: 'English',
  ar: 'العربية',
  bn: 'বাংলা',
  de: 'Deutsch',
  es: 'Español',
  fr: 'Français',
  hi: 'हिन्दी',
  id: 'Bahasa Indonesia',
  it: 'Italiano',
  ja: '日本語',
  ko: '한국어',
  nl: 'Nederlands',
  pt: 'Português',
  ru: 'Русский',
  th: 'ไทย',
  tr: 'Türkçe',
  vi: 'Tiếng Việt',
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
});

export function catalogPath(code) {
  if (!Object.hasOwn(languages, code) || code === 'en') return undefined;
  return code === 'zh-CN' ? 'zh-CN.js' : 'locales/' + code + '.js';
}
