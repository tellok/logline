import { getLocale, t } from './preferences.js';

// Capture the authored shell once, before API data or user-entered values are rendered.
const labels = Array.from(document.querySelectorAll('[data-i18n]'), (element) => ({
  element,
  key: element.textContent.trim().replace(/\s+/g, ' '),
}));
const attributes = [];
for (const name of ['aria-label', 'placeholder', 'title']) {
  for (const element of document.querySelectorAll('[' + name + ']')) {
    attributes.push({ element, name, key: element.getAttribute(name) });
  }
}

export function localizePage() {
  document.documentElement.lang = getLocale();
  document.documentElement.dir = getLocale() === 'ar' ? 'rtl' : 'ltr';
  for (const { element, key } of labels) element.textContent = t(key);
  for (const { element, name, key } of attributes) element.setAttribute(name, t(key));
}
