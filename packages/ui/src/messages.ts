import { createContext, useContext } from 'react';
import { createIntl, createIntlCache } from '@formatjs/intl';

import en from './locales/en.json';
import ru from './locales/ru.json';

export const englishMessages = en;
export const catalogs = { en, ru } satisfies Record<string, Record<keyof typeof en, string>>;
export type Locale = keyof typeof catalogs;

export type MessageId = keyof typeof englishMessages;
export type Translate = (id: MessageId, values?: Record<string, string | number>) => string;

// Standalone primitives and stories have no application locale provider.
const intlCache = createIntlCache();
const englishIntl = createIntl({ locale: 'en', messages: englishMessages }, intlCache);

export const englishTranslate: Translate = (id, values) =>
  englishIntl.formatMessage({ id, defaultMessage: englishMessages[id] }, values);

export const englishLocalize = (text: string): string => text;

let activeTranslate: Translate = englishTranslate;

export function setActiveTranslate(translate: Translate): void {
  activeTranslate = translate;
}

export function translateActive(id: MessageId, values?: Record<string, string | number>): string {
  return activeTranslate(id, values);
}

const englishIds = new Map<string, MessageId>();
for (const id of Object.keys(englishMessages) as MessageId[]) {
  if (!englishIds.has(englishMessages[id])) englishIds.set(englishMessages[id], id);
}

/** Translates exact English default UI copy emitted by controllers and helpers. */
export function localizeMessage(text: string, t: Translate): string {
  const id = englishIds.get(text);
  return id === undefined ? text : t(id);
}

export function compileMessages(
  messages: Record<MessageId, string>,
  locale = 'en',
): { readonly translate: Translate; readonly localize: (text: string) => string } {
  const intl = createIntl({ locale, messages }, intlCache);
  const translate: Translate = (id, values) =>
    intl.formatMessage({ id, defaultMessage: englishMessages[id] }, values);
  return { translate, localize: (text) => localizeMessage(text, translate) };
}

export const MessagesContext = createContext<Translate>(englishTranslate);

/** Translates exact English default UI copy using the ambient message translator. */
export const LocalizeTextContext = createContext<(text: string) => string>(englishLocalize);

export function useLocalizeText(): (text: string) => string {
  return useContext(LocalizeTextContext);
}

export function useMessages(): Translate {
  return useContext(MessagesContext);
}
