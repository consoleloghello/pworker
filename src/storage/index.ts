/**
 * 存储抽象层（当前用于服务的一键开关：key = service:enabled）。
 *
 * 在路由里 `const storage = createStorage(env)` 即可：
 *   - 有 KV 绑定 STORAGE 时用 KV 实现（生产环境，多 isolate 共享、持久化）
 *   - 没有绑定时退回内存实现（同一 isolate 内共享，仅作本地调试/单测兜底）
 *
 * 换成 D1 / Durable Objects 也只需要再实现一个 Storage。
 */
import type { Env } from '../env';
import { KvStorage } from './kv';

export interface Storage {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

/** 进程内存实现：Worker 被回收或跨 isolate 时数据丢失，仅作兜底与单测使用 */
export class MemoryStorage implements Storage {
  private readonly map: Map<string, string>;

  constructor(map: Map<string, string> = new Map()) {
    this.map = map;
  }

  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

/** 没有 KV 绑定时的兜底实例：同一 isolate 内共享，这样开关状态在本地调试/单测里也能保持 */
const memoryFallback = new MemoryStorage();

/** 按环境选择存储实现：有 KV 绑定用 KV，没有则退回模块级内存单例 */
export function createStorage(env: Env): Storage {
  return env.STORAGE ? new KvStorage(env.STORAGE) : memoryFallback;
}
