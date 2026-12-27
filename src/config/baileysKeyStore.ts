import { Buffer } from 'buffer';
import {
  BufferJSON,
  type SignalDataSet,
  type SignalDataTypeMap,
  type SignalKeyStore,
} from '@whiskeysockets/baileys';
import type { AuthDBAdapter, StoredDataType } from './authStorage.js';

type StoredValue = { value: string; type: StoredDataType };

/**
 * Типы, чьё имя начинается так же, как у другого типа, но является отдельным типом.
 * Ключ в БД — `${type}-${id}`, поэтому `sender-key-…` захватил бы и `sender-key-memory-…`.
 */
const NESTED_TYPES: Partial<Record<keyof SignalDataTypeMap, string[]>> = {
  'sender-key': ['sender-key-memory-'],
};

export function encodeSignalValue(value: unknown): StoredValue {
  if (value instanceof Buffer) {
    return { value: value.toString('base64'), type: 'buffer' };
  }
  return {
    value: Buffer.from(JSON.stringify(value, BufferJSON.replacer), 'utf8').toString('base64'),
    type: 'base64_json',
  };
}

export function decodeSignalValue(stored: StoredValue): unknown {
  const raw = Buffer.from(stored.value, 'base64');
  if (stored.type === 'buffer') return raw;
  if (stored.type === 'base64_json') return JSON.parse(raw.toString('utf8'), BufferJSON.reviver);
  return undefined;
}

export function createSignalKeyStore(
  authDB: AuthDBAdapter,
  onDecodeError: (key: string, error: unknown) => void = () => undefined
): Required<SignalKeyStore> {
  const read = (key: string, stored: StoredValue): unknown => {
    try {
      return decodeSignalValue(stored);
    } catch (error) {
      onDecodeError(key, error);
      return undefined;
    }
  };

  const keysOf = async (type: keyof SignalDataTypeMap): Promise<string[]> => {
    const nested = NESTED_TYPES[type] ?? [];
    const keys = await authDB.listKeys(`${type}-`);
    return keys.filter((key) => !nested.some((prefix) => key.startsWith(prefix)));
  };

  return {
    async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
      const data: { [id: string]: SignalDataTypeMap[T] } = {};
      await Promise.all(
        ids.filter(Boolean).map(async (id) => {
          const key = `${type}-${id}`;
          const stored = await authDB.get(key);
          const value = stored ? read(key, stored) : undefined;
          if (value !== undefined && value !== null) data[id] = value as SignalDataTypeMap[T];
        })
      );
      return data;
    },

    async set(data: SignalDataSet) {
      const tasks: Promise<void>[] = [];
      for (const [type, records] of Object.entries(data)) {
        for (const [id, value] of Object.entries(records ?? {})) {
          const key = `${type}-${id}`;
          if (value === null || value === undefined) {
            tasks.push(authDB.delete(key));
          } else {
            const encoded = encodeSignalValue(value);
            tasks.push(authDB.set(key, encoded.value, encoded.type));
          }
        }
      }
      await Promise.all(tasks);
    },

    async clear() {
      // creds — не сигнальный ключ, его удаляет только выход из сессии.
      const keys = await authDB.listKeys('');
      await Promise.all(keys.filter((key) => key !== 'creds').map((key) => authDB.delete(key)));
    },

    async *listIds<T extends keyof SignalDataTypeMap>(type: T) {
      for (const key of await keysOf(type)) yield key.slice(type.length + 1);
    },

    async *list<T extends keyof SignalDataTypeMap>(type: T) {
      for (const key of await keysOf(type)) {
        const stored = await authDB.get(key);
        const value = stored ? read(key, stored) : undefined;
        if (value === undefined || value === null) continue;
        yield [key.slice(type.length + 1), value as SignalDataTypeMap[T]] as const;
      }
    },
  };
}
