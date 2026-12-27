// Пакет Baileys поставляется только как ESM, поэтому в Jest подменяем единственную
// нужную часть — BufferJSON — в том же формате.
jest.mock('@whiskeysockets/baileys', () => ({
  BufferJSON: {
    replacer: (_key: string, value: any) =>
      value instanceof Uint8Array || value?.type === 'Buffer'
        ? { type: 'Buffer', data: Buffer.from(value?.data ?? value).toString('base64') }
        : value,
    reviver: (_key: string, value: any) =>
      value?.type === 'Buffer' ? Buffer.from(value.data, 'base64') : value,
  },
}));

import { createSignalKeyStore } from '../baileysKeyStore';

function memoryDb() {
  const rows = new Map<string, any>();
  return {
    rows,
    get: async (key: string) => rows.get(key) ?? null,
    set: async (key: string, value: string, type: any) => void rows.set(key, { value, type }),
    delete: async (key: string) => void rows.delete(key),
    listKeys: async (prefix: string) => [...rows.keys()].filter((key) => key.startsWith(prefix)),
  };
}

async function collect<T>(iterable: AsyncIterable<T>) {
  const result: T[] = [];
  for await (const item of iterable) result.push(item);
  return result;
}

describe('createSignalKeyStore', () => {
  it('сохраняет буферы, объекты и новый тип message-secret', async () => {
    const store = createSignalKeyStore(memoryDb());
    const secret = Buffer.alloc(32, 7);
    await store.set({
      session: { a: Buffer.from('session') },
      'message-secret': { m1: { secret, timestampS: 10 } as any },
      'lid-mapping': { '777': '123' },
    });

    expect((await store.get('session', ['a'])).a).toEqual(Buffer.from('session'));
    expect((await store.get('message-secret', ['m1'])).m1).toEqual({ secret, timestampS: 10 });
    expect(await store.get('lid-mapping', ['777', 'нет'])).toEqual({ '777': '123' });
  });

  it('null удаляет запись', async () => {
    const db = memoryDb();
    const store = createSignalKeyStore(db);
    await store.set({ 'lid-mapping': { x: '1' } });
    await store.set({ 'lid-mapping': { x: null } });
    expect(db.rows.size).toBe(0);
  });

  it('не путает sender-key и sender-key-memory при перечислении', async () => {
    const store = createSignalKeyStore(memoryDb());
    await store.set({
      'sender-key': { group: Buffer.from('k') },
      'sender-key-memory': { group: { jid: true } },
    });
    expect(await collect(store.listIds('sender-key'))).toEqual(['group']);
    expect(await collect(store.list('sender-key-memory'))).toEqual([['group', { jid: true }]]);
  });

  it('пропускает повреждённую запись и сообщает о ней', async () => {
    const db = memoryDb();
    const onError = jest.fn();
    db.rows.set('lid-mapping-x', { value: Buffer.from('{oops').toString('base64'), type: 'base64_json' });
    expect(await createSignalKeyStore(db, onError).get('lid-mapping', ['x'])).toEqual({});
    expect(onError).toHaveBeenCalledWith('lid-mapping-x', expect.any(Error));
  });

  it('clear не трогает creds', async () => {
    const db = memoryDb();
    db.rows.set('creds', { value: '', type: 'base64_json' });
    const store = createSignalKeyStore(db);
    await store.set({ 'lid-mapping': { x: '1' } });
    await store.clear();
    expect([...db.rows.keys()]).toEqual(['creds']);
  });
});
