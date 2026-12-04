import type { LogLevelName } from '../../core/constants';
import { LOG_LEVELS } from '../../core/constants';
import type { ReportingEvent, ReportingJsonValue } from './snapshot';
import type { ReportingPersistedEntry, ReportingStorage } from './types';

export interface IndexedDBReportingStorageOptions {
  /** IndexedDB database name for the reporting retry outbox. Defaults to `'logline-reporting'`. */
  readonly databaseName?: string;
  /** Maximum persisted entries retained across restarts. Defaults to `1000`. */
  readonly maxEntries?: number;
}

const STORE_NAME = 'outbox';
const DB_VERSION = 1;

interface StoredRow {
  readonly id: string;
  readonly event: ReportingEvent;
  readonly created: number;
  readonly attempts: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isJsonValue(value: unknown, depth = 0): value is ReportingJsonValue {
  if (depth > 8) return false;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 32 && value.every((item) => isJsonValue(item, depth + 1));
  if (!isPlainRecord(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= 64 && entries.every(([k, v]) => k.length <= 128 && isJsonValue(v, depth + 1));
}

function isLevel(value: unknown): value is LogLevelName {
  return typeof value === 'string' && LOG_LEVELS.some((level) => level === value);
}

/** Validate untrusted persisted entries loaded from browser or disk storage. */
export function isValidPersistedEntry(input: unknown): input is ReportingPersistedEntry {
  if (!isPlainRecord(input)) return false;
  const { event, created, attempts } = input;
  if (
    !Number.isSafeInteger(created) ||
    typeof created !== 'number' ||
    created < 0 ||
    !Number.isSafeInteger(attempts) ||
    typeof attempts !== 'number' ||
    attempts < 0
  )
    return false;
  if (!isPlainRecord(event)) return false;
  const { id, level, timestamp, message, fields, context, tags } = event;
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > 128 ||
    !isLevel(level) ||
    typeof timestamp !== 'number' ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0 ||
    typeof message !== 'string' ||
    message.length > 65_536
  )
    return false;
  if (fields !== undefined && (!isPlainRecord(fields) || !isJsonValue(fields))) return false;
  if (context !== undefined && (!isPlainRecord(context) || !isJsonValue(context))) return false;
  if (
    tags !== undefined &&
    (!isPlainRecord(tags) ||
      Object.entries(tags).length > 16 ||
      Object.entries(tags).some(([k, v]) => !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(k) || typeof v !== 'string' || !v))
  )
    return false;
  return true;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });
}

/**
 * Create an optional IndexedDB-backed retry outbox for `createReportingLoggingPlugin({ storage })`.
 * No database connection is opened on construction.
 */
export function createIndexedDBReportingStorage(options: IndexedDBReportingStorageOptions = {}): ReportingStorage {
  const databaseName = options.databaseName ?? 'logline-reporting';
  const maxEntries = options.maxEntries ?? 1000;
  if (typeof databaseName !== 'string' || !databaseName.trim() || databaseName.length > 128)
    throw new TypeError('Invalid reporting storage databaseName');
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 100_000)
    throw new RangeError('Invalid reporting storage maxEntries');

  let opening: Promise<IDBDatabase> | undefined;

  function open(): Promise<IDBDatabase> {
    if (opening) return opening;
    const factory = globalThis.indexedDB;
    if (!factory || typeof factory.open !== 'function') {
      return Promise.reject(new Error('IndexedDB is unavailable'));
    }
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(databaseName, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('by_created', 'created');
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          opening = undefined;
        };
        resolve(db);
      };
      req.onerror = () => {
        opening = undefined;
        reject(req.error ?? new Error('Unable to open reporting IndexedDB'));
      };
      req.onblocked = () => {
        opening = undefined;
        reject(new Error('Reporting IndexedDB open blocked'));
      };
    });
    return opening;
  }

  return {
    async load(): Promise<readonly ReportingPersistedEntry[]> {
      const db = await open();
      const tx = db.transaction(STORE_NAME, 'readonly');
      const rawRows: unknown = await requestToPromise(tx.objectStore(STORE_NAME).index('by_created').getAll());
      await transactionDone(tx);
      if (!Array.isArray(rawRows)) return [];
      const valid: ReportingPersistedEntry[] = [];
      for (const row of rawRows) {
        if (isValidPersistedEntry(row)) {
          valid.push({ event: row.event, created: row.created, attempts: row.attempts });
        }
      }
      return valid;
    },
    async put(entries: readonly ReportingPersistedEntry[]): Promise<void> {
      if (!entries.length) return;
      const db = await open();
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const entry of entries) {
        const row: StoredRow = {
          id: entry.event.id,
          event: entry.event,
          created: entry.created,
          attempts: entry.attempts,
        };
        store.put(row);
      }
      const count = await requestToPromise(store.count());
      if (count > maxEntries) {
        let excess = count - maxEntries;
        const index = store.index('by_created');
        await new Promise<void>((resolve, reject) => {
          const cursorReq = index.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor || excess <= 0) {
              resolve();
              return;
            }
            cursor.delete();
            excess--;
            cursor.continue();
          };
          cursorReq.onerror = () => reject(cursorReq.error ?? new Error('Outbox eviction failed'));
        });
      }
      await transactionDone(tx);
    },
    async remove(ids: readonly string[]): Promise<void> {
      if (!ids.length) return;
      const db = await open();
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const id of ids) store.delete(id);
      await transactionDone(tx);
    },
    async clear(): Promise<void> {
      const db = await open();
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      await transactionDone(tx);
    },
  };
}
