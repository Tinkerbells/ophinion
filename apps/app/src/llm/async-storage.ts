// New file (not derived from Paseo): lazy AsyncStorage adapter for the daemon-scoped LLM cache.
// The native module is loaded on first storage use so non-native entry points stay importable.

import type { AsyncKeyValueStorage } from '@ophinion/client/llm';

interface NativeStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<string[]>;
}

let storagePromise: Promise<AsyncKeyValueStorage> | null = null;

function loadStorage(): Promise<AsyncKeyValueStorage> {
  if (storagePromise !== null) return storagePromise;
  storagePromise = import('@react-native-async-storage/async-storage')
    .then((module) => {
      const native = module.default as unknown as NativeStorage;
      const adapter: AsyncKeyValueStorage = {
        getItem: (key) => native.getItem(key),
        setItem: (key, value) => native.setItem(key, value),
        removeItem: (key) => native.removeItem(key),
        getAllKeys: async () => (await native.getAllKeys()) ?? [],
      };
      return adapter;
    })
    .catch((error: unknown) => {
      storagePromise = null;
      throw error;
    });
  return storagePromise;
}

/** Adapts AsyncStorage behind the client persistence seam without an import-time native load. */
export function createAsyncKeyValueStorage(): AsyncKeyValueStorage {
  return {
    getItem: async (key) => (await loadStorage()).getItem(key),
    setItem: async (key, value) => (await loadStorage()).setItem(key, value),
    removeItem: async (key) => (await loadStorage()).removeItem(key),
    getAllKeys: async () => (await loadStorage()).getAllKeys(),
  };
}
