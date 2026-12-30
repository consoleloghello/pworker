import type { Env } from './env';

/** 配置错误（来自 wrangler.toml 的 [vars]），统一映射成 500 invalid_config */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface RouteConfig {
  /** 归一化后的路由前缀，如 "/oa"（无尾部斜杠） */
  prefix: string;
  /** 上游地址（已保证 https） */
  target: URL;
  /** 是否剥离前缀（默认 true） */
  strip: boolean;
  /** 是否注入全局 UPSTREAM_KEY（默认 true） */
  inject: boolean;
}

export interface ProxyConfig {
  token: string | null;
  upstreamKey: string | null;
  adminToken: string | null;
  allowHosts: string[];
  allowAllHosts: boolean;
  routes: RouteConfig[];
  timeoutMs: number;
  deleteHeaders: string[];
  /** 开关状态未写入 KV 时的默认值（生产配置 false：默认关闭，需要时手动开） */
  defaultEnabled: boolean;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;

function splitCsv(input: string): string[] {
  return input
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function normalizeSecret(value: string | undefined): string | null {
  const v = (value ?? '').trim();
  return v.length > 0 ? v : null;
}

/** 主机名（至少两段，允许 IP）：a.com / api.a.com / 1.2.3.4 */
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/**
 * 解析 ALLOW_HOSTS。
 * 空列表 = 拒绝一切；"*" = 放行所有 https 主机；"*.example.com" 只匹配子域（不含 example.com 根域本身）。
 * 白名单项非法时抛出 ConfigError，避免写错了却静默不生效。
 */
export function parseAllowHosts(input: string): { allowHosts: string[]; allowAllHosts: boolean } {
  const entries = splitCsv(input).map((s) => s.toLowerCase());
  let allowAllHosts = false;
  const allowHosts: string[] = [];
  for (const entry of entries) {
    if (entry === '*') {
      allowAllHosts = true;
      continue;
    }
    const isWildcard = entry.startsWith('*.');
    const host = isWildcard ? entry.slice(2) : entry;
    if (!HOST_RE.test(host)) {
      throw new ConfigError(
        `ALLOW_HOSTS 中存在非法项 "${entry}"（示例：api.github.com 或 *.example.com，不要带协议、端口或路径）`,
      );
    }
    allowHosts.push(entry);
  }
  return { allowHosts, allowAllHosts };
}

function normalizePrefix(raw: string): string {
  let prefix = raw.trim();
  if (!prefix.startsWith('/')) prefix = `/${prefix}`;
  prefix = prefix.replace(/\/+$/, '');
  if (prefix === '') {
    throw new ConfigError('ROUTES 的前缀不能是 "/"（会吞掉 /proxy、/health 等内置路径），请用 "/xxx" 形式');
  }
  if (prefix === '/proxy' || prefix === '/health' || prefix === '/echo') {
    throw new ConfigError(`ROUTES 前缀 "${prefix}" 与内置路径冲突`);
  }
  if (/[\s?#]/.test(prefix)) {
    throw new ConfigError(`ROUTES 前缀 "${raw}" 含非法字符（不能有空格、?、#）`);
  }
  return prefix;
}

/**
 * 解析 ROUTES：{"/前缀": "https://上游"} 或 {"/前缀": {"target": "https://上游", "strip": true, "inject": true}}。
 * 返回按前缀长度降序排序的数组，保证最长前缀优先匹配。
 */
export function parseRoutes(input: string): RouteConfig[] {
  const text = input.trim();
  if (!text) return [];

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`ROUTES 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('ROUTES 必须是形如 {"/oa":"https://api.openai.com"} 的 JSON 对象');
  }

  const routes: RouteConfig[] = [];
  const seen = new Set<string>();
  for (const [rawPrefix, value] of Object.entries(raw as Record<string, unknown>)) {
    const prefix = normalizePrefix(rawPrefix);
    if (seen.has(prefix)) throw new ConfigError(`ROUTES 中存在重复前缀：${prefix}`);
    seen.add(prefix);

    let targetText: string;
    let strip = true;
    let inject = true;
    if (typeof value === 'string') {
      targetText = value;
    } else if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof (value as Record<string, unknown>).target === 'string'
    ) {
      const obj = value as Record<string, unknown>;
      targetText = obj.target as string;
      strip = obj.strip !== false;
      inject = obj.inject !== false;
    } else {
      throw new ConfigError(
        `ROUTES["${rawPrefix}"] 必须是上游 URL 字符串，或 {"target":"https://...","strip":true,"inject":true}`,
      );
    }

    let target: URL;
    try {
      target = new URL(targetText);
    } catch {
      throw new ConfigError(`ROUTES["${rawPrefix}"] 的上游地址不是合法 URL：${targetText}`);
    }
    if (target.protocol !== 'https:') {
      throw new ConfigError(`ROUTES["${rawPrefix}"] 的上游必须是 https://（收到：${targetText}）`);
    }
    if (target.search || target.hash) {
      throw new ConfigError(`ROUTES["${rawPrefix}"] 的上游地址不要带查询串或 #：${targetText}`);
    }
    // 去掉尾部斜杠，方便拼接前缀
    target.pathname = target.pathname.replace(/\/+$/, '') || '/';

    routes.push({ prefix, target, strip, inject });
  }

  routes.sort((a, b) => b.prefix.length - a.prefix.length);
  return routes;
}

export function parseTimeout(input: string | undefined): number {
  const text = (input ?? '').trim();
  if (!text) return DEFAULT_TIMEOUT_MS;
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ConfigError(`TIMEOUT_MS 必须是正整数（毫秒），收到：${input}`);
  }
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(n)));
}

/**
 * 解析 DEFAULT_ENABLED：缺省或空串按 true（保持旧行为，本地调试/旧环境不配也是开的）。
 * 生产 wrangler.toml 显式配置 DEFAULT_ENABLED = "false"（默认关闭）。
 */
export function parseDefaultEnabled(input: string | undefined): boolean {
  const text = (input ?? '').trim().toLowerCase();
  if (text === '' || text === 'true' || text === '1' || text === 'on' || text === 'yes') return true;
  if (text === 'false' || text === '0' || text === 'off' || text === 'no') return false;
  throw new ConfigError(`DEFAULT_ENABLED 必须是 true / false（或 1/0、on/off），收到：${input}`);
}

export function parseConfig(env: Env): ProxyConfig {
  const { allowHosts, allowAllHosts } = parseAllowHosts(env.ALLOW_HOSTS ?? '');
  return {
    token: normalizeSecret(env.TOKEN),
    upstreamKey: normalizeSecret(env.UPSTREAM_KEY),
    adminToken: normalizeSecret(env.ADMIN_TOKEN),
    allowHosts,
    allowAllHosts,
    routes: parseRoutes(env.ROUTES ?? ''),
    timeoutMs: parseTimeout(env.TIMEOUT_MS),
    deleteHeaders: splitCsv(env.DELETE_HEADERS ?? '').map((h) => h.toLowerCase()),
    defaultEnabled: parseDefaultEnabled(env.DEFAULT_ENABLED),
  };
}

const cache = new WeakMap<object, ProxyConfig>();

/** 带缓存的配置读取：同一个 env 对象只解析一次（解析失败不缓存，错误每次都会抛出） */
export function getConfig(env: Env): ProxyConfig {
  const cached = cache.get(env);
  if (cached) return cached;
  const parsed = parseConfig(env);
  cache.set(env, parsed);
  return parsed;
}
