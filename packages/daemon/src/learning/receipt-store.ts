// Indexed receipt lookup over the append-only journal: key -> byte offset/length, a retired
// session set, and a bounded hot cache of parsed records. Cold hits read the exact line bytes from
// disk; misses never scan the log. The journal log stays the single source of truth.

import { open, readFile } from 'node:fs/promises';
import {
  identityKey,
  lookupMutationRecord,
  LEARNING_RECEIPT_CACHE_DEFAULT_SIZE,
  splitLearningJournalContent,
  type LearningJournalEntry,
  type LearningJournalMutationRecord,
  type LearningReceiptLookup,
  type LearningSessionRetiredRecord,
  type LearningTransactionLookup,
} from './receipt.js';

export type ParsedScanLine = (
  line: string,
  lineNumber: number,
  complete: boolean,
) => LearningJournalEntry | null;

export interface LearningReceiptLocation {
  offset: number;
  length: number;
}

export interface LearningReceiptIndexSnapshot {
  receipts: Map<string, LearningReceiptLocation>;
  retiredClients: Set<string>;
  retired: Map<string, LearningReceiptLocation>;
}

export interface LearningReceiptStoreOptions {
  journalPath: string;
  parseLine: ParsedScanLine;
  /** Maximum parsed receipt records kept hot in memory. Defaults to 512. */
  maxCacheEntries?: number;
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

export function createLearningReceiptIndex(): LearningReceiptIndexSnapshot {
  return { receipts: new Map(), retiredClients: new Set(), retired: new Map() };
}

export class LearningReceiptStore {
  readonly maxCacheEntries: number;
  private readonly journalPath: string;
  private readonly parseLine: ParsedScanLine;
  private readonly cache = new Map<string, LearningJournalMutationRecord>();
  private receipts = new Map<string, LearningReceiptLocation>();
  private retiredClients = new Set<string>();
  private retired = new Map<string, LearningReceiptLocation>();

  constructor(options: LearningReceiptStoreOptions) {
    this.journalPath = options.journalPath;
    this.parseLine = options.parseLine;
    const maxCacheEntries = options.maxCacheEntries ?? LEARNING_RECEIPT_CACHE_DEFAULT_SIZE;
    if (!Number.isSafeInteger(maxCacheEntries) || maxCacheEntries < 1) {
      throw new RangeError('LearningReceiptStore maxCacheEntries must be a positive integer');
    }
    this.maxCacheEntries = maxCacheEntries;
  }

  get cacheSize(): number {
    return this.cache.size;
  }

  clearCache(): void {
    this.cache.clear();
  }

  replaceIndex(snapshot: LearningReceiptIndexSnapshot): void {
    this.receipts = snapshot.receipts;
    this.retiredClients = snapshot.retiredClients;
    this.retired = snapshot.retired;
    this.clearCache();
  }

  private remember(record: LearningJournalMutationRecord): void {
    const receipt = record.receipt;
    if (receipt === null) return;
    const key = identityKey(receipt.clientId, receipt.transactionId);
    this.cache.delete(key);
    this.cache.set(key, record);
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  indexMutation(record: LearningJournalMutationRecord, location: LearningReceiptLocation): void {
    if (record.receipt !== null) {
      this.receipts.set(
        identityKey(record.receipt.clientId, record.receipt.transactionId),
        location,
      );
    }
    this.remember(record);
  }

  indexRetired(record: LearningSessionRetiredRecord, location: LearningReceiptLocation): void {
    this.retiredClients.add(record.clientId);
    this.retired.set(record.clientId, location);
  }

  private async readEntryAt(location: LearningReceiptLocation): Promise<LearningJournalEntry> {
    const handle = await open(this.journalPath, 'r');
    try {
      const buffer = Buffer.allocUnsafe(location.length);
      const { bytesRead } = await handle.read(buffer, 0, location.length, location.offset);
      if (bytesRead !== location.length) {
        throw new Error('Indexed journal record is truncated');
      }
      const entry = this.parseLine(buffer.toString('utf8'), 0, true);
      if (entry === null) throw new Error('Indexed journal record is not parseable');
      return entry;
    } finally {
      await handle.close();
    }
  }

  private async readMutationAt(
    location: LearningReceiptLocation,
  ): Promise<LearningJournalMutationRecord> {
    const entry = await this.readEntryAt(location);
    if (entry.outcome !== 'accepted' && entry.outcome !== 'refused') {
      throw new Error('Indexed journal receipt does not reference a mutation record');
    }
    return entry;
  }

  async lookup(lookup: LearningTransactionLookup): Promise<LearningReceiptLookup> {
    const key = identityKey(lookup.clientId, lookup.transactionId);
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      const resolved = lookupMutationRecord(cached, lookup);
      if (resolved !== null) return resolved;
    }
    const location = this.receipts.get(key);
    if (location === undefined) {
      if (this.retiredClients.has(lookup.clientId)) {
        return { status: 'retired', clientId: lookup.clientId };
      }
      return { status: 'missing' };
    }
    const record = await this.readMutationAt(location);
    this.remember(record);
    return lookupMutationRecord(record, lookup) ?? { status: 'missing' };
  }

  async findSessionRetired(clientId: string): Promise<LearningSessionRetiredRecord | null> {
    const location = this.retired.get(clientId);
    if (location === undefined) return null;
    const entry = await this.readEntryAt(location);
    if (entry.outcome !== 'session_retired' || entry.clientId !== clientId) {
      throw new Error('Indexed retired session does not reference a retirement record');
    }
    return entry;
  }

  async isRetired(clientId: string): Promise<boolean> {
    return this.retiredClients.has(clientId);
  }

  /** Standalone helper: scans the retained journal once to rebuild the offset index. */
  async rebuildFromFile(): Promise<void> {
    let content: string;
    try {
      content = await readFile(this.journalPath, 'utf8');
    } catch (error) {
      if (isNotFoundError(error)) {
        this.replaceIndex(createLearningReceiptIndex());
        return;
      }
      throw error;
    }
    const snapshot = createLearningReceiptIndex();
    for (const slice of splitLearningJournalContent(content)) {
      if (!slice.terminated && slice.line.length === 0) continue;
      const entry = this.parseLine(slice.line, slice.lineNumber, slice.terminated);
      if (entry === null) continue;
      const location: LearningReceiptLocation = { offset: slice.offset, length: slice.length };
      if (entry.outcome === 'session_retired') {
        snapshot.retiredClients.add(entry.clientId);
        snapshot.retired.set(entry.clientId, location);
      } else if (entry.outcome === 'accepted' || entry.outcome === 'refused') {
        if (entry.receipt !== null) {
          snapshot.receipts.set(
            identityKey(entry.receipt.clientId, entry.receipt.transactionId),
            location,
          );
        }
      }
    }
    this.replaceIndex(snapshot);
  }
}
