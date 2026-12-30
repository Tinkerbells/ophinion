import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { reaction } from 'mobx';
import { observer } from 'mobx-react-lite';
import {
  LocalizeTextContext,
  MessagesContext,
  SelectField,
  Text,
  localizeMessage,
  setActiveTranslate,
  useMessages,
} from '@ophinion/ui';
import { createAsyncKeyValueStorage } from '../llm/async-storage';
import { LanguageStore } from './language';

const LanguageContext = createContext<LanguageStore | null>(null);
const key = 'ophinion.interface.languages.v1';

export const LanguageProvider = observer(function LanguageProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [store] = useState(() => new LanguageStore());
  const [storageError, setStorageError] = useState(false);
  useEffect(() => {
    const storage = createAsyncKeyValueStorage();
    let changed = false;
    let disposed = false;
    let saving = Promise.resolve();
    const stop = reaction(
      () => store.locale,
      (locale) => {
        changed = true;
        saving = saving
          .then(() => storage.setItem(key, locale))
          .then(
            () => setStorageError(false),
            () => setStorageError(true),
          );
      },
    );
    void storage
      .getItem(key)
      .then((json) => {
        if (disposed || changed || !json) return;
        store.restore(json);
      })
      .catch(() => setStorageError(true));
    return () => {
      disposed = true;
      stop();
    };
  }, [store]);
  const translate = store.translate;
  setActiveTranslate(translate);
  return (
    <LanguageContext.Provider value={store}>
      <LocalizeTextContext.Provider value={(text) => localizeMessage(text, translate)}>
        <MessagesContext.Provider value={translate}>
          {storageError ? <Text variant="caption">{translate('storageError')}</Text> : null}
          {children}
        </MessagesContext.Provider>
      </LocalizeTextContext.Provider>
    </LanguageContext.Provider>
  );
});

export const LanguageSettings = observer(function LanguageSettings() {
  const store = useContext(LanguageContext);
  const t = useMessages();
  if (!store) return null;
  return (
    <SelectField
      label={t('language')}
      value={store.locale}
      options={store.options}
      onChange={(value) => store.select(value)}
    />
  );
});
