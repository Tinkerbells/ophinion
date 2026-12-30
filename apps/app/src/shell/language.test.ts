import { autorun } from 'mobx';
import { expect, test } from 'vitest';
import { createIntl } from '@formatjs/intl';
import { catalogs, englishMessages } from '@ophinion/ui/messages';
import { LanguageStore } from './language';

test('built-in languages switch reactively and reuse the formatter when switched back', () => {
  const store = new LanguageStore();
  const seen: string[] = [];
  const stop = autorun(() => {
    seen.push(store.translate('modelName', { name: 'Alpha' }));
  });
  store.select('ru');
  const first = store.translate;
  store.select('en');
  store.select('ru');
  stop();
  const translated = catalogs.ru.modelName.replace('{name}', 'Alpha');
  expect(translated).not.toBe('Model: Alpha');
  expect(seen).toEqual(['Model: Alpha', translated, 'Model: Alpha', translated]);
  expect(store.translate).toBe(first);
});

test('restoring the selected locale cannot override bundled translations', () => {
  const store = new LanguageStore();
  store.restore(
    JSON.stringify({ locale: 'ru', packs: [{ locale: 'ru', messages: { study: 'Old copy' } }] }),
  );
  expect(store.translate('study')).toBe(catalogs.ru.study);
  store.restore('en');
  store.restore('unknown');
  expect(store.translate('study')).toBe('Study actions');
});

for (const [locale, messages] of Object.entries(catalogs)) {
  test(locale + ' messages use valid ICU syntax and the English arguments', () => {
    const intl = createIntl({ locale, messages });
    expect(Object.keys(messages).sort()).toEqual(Object.keys(englishMessages).sort());
    for (const [id, text] of Object.entries(messages)) {
      const args = (value: string) =>
        Array.from(value.matchAll(/\{(\w+)[,}]/g), (match) => match[1]).sort();
      expect(args(text), id).toEqual(args(englishMessages[id as keyof typeof englishMessages]));
      expect(text.trim(), id).not.toBe('');
      intl.formatters.getMessageFormat(text, locale);
    }
  });
}
