import { makeAutoObservable, observable } from 'mobx';
import { catalogs, compileMessages, type Locale, type Translate } from '@ophinion/ui/messages';

function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && Object.hasOwn(catalogs, value);
}

const options = Object.keys(catalogs).map((value) => ({
  value,
  label:
    typeof Intl.DisplayNames === 'function'
      ? (new Intl.DisplayNames([value], { type: 'language' }).of(value) ?? value)
      : value,
}));

export class LanguageStore {
  locale: Locale = 'en';
  readonly options = options;
  private readonly translations = observable.map<Locale, Translate>(undefined, { deep: false });

  constructor() {
    makeAutoObservable(this, { options: false });
    this.select('en');
  }

  get translate(): Translate {
    return this.translations.get(this.locale)!;
  }

  select(locale: string) {
    if (!isLocale(locale)) return;
    if (!this.translations.has(locale)) {
      this.translations.set(locale, compileMessages(catalogs[locale], locale).translate);
    }
    this.locale = locale;
  }

  restore(saved: string) {
    // Older builds stored imported packs alongside the selection. Never load their contents.
    if (saved.startsWith('{')) {
      const previous: unknown = JSON.parse(saved);
      if (
        previous &&
        typeof previous === 'object' &&
        'locale' in previous &&
        isLocale(previous.locale)
      )
        this.select(previous.locale);
    } else this.select(saved);
  }
}
