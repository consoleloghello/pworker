import { describe, expect, it } from 'vitest';
import { createStorage, MemoryStorage } from '../src/storage';
import { KvStorage } from '../src/storage/kv';

describe('MemoryStorage', () => {
  it('get / put / delete', async () => {
    const storage = new MemoryStorage();
    expect(await storage.get('missing')).toBeNull();
    await storage.put('k', 'v');
    expect(await storage.get('k')).toBe('v');
    await storage.put('k', 'v2');
    expect(await storage.get('k')).toBe('v2');
    await storage.delete('k');
    expect(await storage.get('k')).toBeNull();
  });
});

describe('KvStorage', () => {
  it('委托给底层 KV 绑定', async () => {
    const data = new Map<string, string>();
    const kv = {
      get: async (key: string) => data.get(key) ?? null,
      put: async (key: string, value: string) => void data.set(key, value),
      delete: async (key: string) => void data.delete(key),
    } as unknown as KVNamespace;

    const storage = new KvStorage(kv);
    await storage.put('k', 'v', { expirationTtl: 60 });
    expect(await storage.get('k')).toBe('v');
    await storage.delete('k');
    expect(await storage.get('k')).toBeNull();
  });
});

describe('createStorage', () => {
  it('有 KV 绑定用 KvStorage，否则退回 MemoryStorage', () => {
    const fakeKv = { get: async () => null, put: async () => {}, delete: async () => {} } as unknown as KVNamespace;
    expect(createStorage({ STORAGE: fakeKv })).toBeInstanceOf(KvStorage);
    expect(createStorage({})).toBeInstanceOf(MemoryStorage);
  });

  it('没有 KV 绑定时返回同一个内存兜底实例（同一 isolate 内状态共享）', async () => {
    const a = createStorage({});
    const b = createStorage({});
    expect(a).toBe(b);
    await a.put('fallback-key', 'v');
    expect(await b.get('fallback-key')).toBe('v');
    await a.delete('fallback-key');
  });
});
