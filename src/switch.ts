/**
 * 一键开关：把服务的开启/关闭状态存到存储层（生产环境是 KV 绑定 STORAGE）。
 * 没有记录时回退到配置 DEFAULT_ENABLED；KV 读取失败也回退默认值（默认关闭即 fail-closed）。
 */
import type { ProxyConfig } from './config';
import type { Storage } from './storage';

/** 存储里的 key；值为 "true" 表示开启，其余（含不存在）按默认值处理 */
export const SWITCH_KEY = 'service:enabled';

/** 读取服务是否开启 */
export async function isServiceEnabled(storage: Storage, config: ProxyConfig): Promise<boolean> {
  try {
    const raw = await storage.get(SWITCH_KEY);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch (err) {
    // 读取异常不应让所有请求 500：退回默认状态（生产 DEFAULT_ENABLED=false，即安全关闭）
    console.error('switch read failed:', err instanceof Error ? err.message : String(err));
  }
  return config.defaultEnabled;
}

/** 写入服务开关状态：true 开启 / false 关闭 */
export async function setServiceEnabled(storage: Storage, enabled: boolean): Promise<void> {
  await storage.put(SWITCH_KEY, enabled ? 'true' : 'false');
}
