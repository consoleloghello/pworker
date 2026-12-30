import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { parseConfig } from '../src/config';
import { isServiceEnabled, setServiceEnabled, SWITCH_KEY } from '../src/switch';
import { MemoryStorage } from '../src/storage';

const BASE = 'https://proxy.test';
const TOKEN = 'unit-test-auth-value';
const ADMIN_TOKEN = 'unit-test-admin-value';
const ctx = {} as ExecutionContext;

function fakeKv(data: Map<string, string> = new Map()): KVNamespace {
  return {
    get: async (key: string) => data.get(key) ?? null,
    put: async (key: string, value: string) => void data.set(key, value),
    delete: async (key: string) => void data.delete(key),
  } as unknown as KVNamespace;
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    TOKEN,
    ADMIN_TOKEN,
    ALLOW_HOSTS: 'api.github.com',
    ROUTES: JSON.stringify({ '/oa': 'https://api.openai.com' }),
    TIMEOUT_MS: '30000',
    DEFAULT_ENABLED: 'false',
    STORAGE: fakeKv(),
    ...overrides,
  };
}

async function call(
  path: string,
  init: RequestInit = {},
  env: Env = makeEnv(),
): Promise<Response> {
  return worker.fetch(new Request(BASE + path, init), env, ctx);
}

const adminHeaders = { 'x-admin-token': ADMIN_TOKEN };
const userHeaders = { 'x-token': TOKEN };

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 开关读取/写入
// ---------------------------------------------------------------------------

describe('开关模块', () => {
  it('没有记录时使用 defaultEnabled', async () => {
    const storage = new MemoryStorage();
    const offConfig = parseConfig({ DEFAULT_ENABLED: 'false' });
    const onConfig = parseConfig({});
    expect(await isServiceEnabled(storage, offConfig)).toBe(false);
    expect(await isServiceEnabled(storage, onConfig)).toBe(true);
  });

  it('setServiceEnabled 写入 true/false，并覆盖默认值', async () => {
    const storage = new MemoryStorage();
    const config = parseConfig({ DEFAULT_ENABLED: 'false' });

    await setServiceEnabled(storage, true);
    expect(await storage.get(SWITCH_KEY)).toBe('true');
    expect(await isServiceEnabled(storage, config)).toBe(true);

    await setServiceEnabled(storage, false);
    expect(await storage.get(SWITCH_KEY)).toBe('false');
    expect(await isServiceEnabled(storage, config)).toBe(false);

    await storage.delete(SWITCH_KEY);
  });

  it('存储里是无法识别的值时回退默认值', async () => {
    const storage = new MemoryStorage();
    await storage.put(SWITCH_KEY, 'garbage');
    expect(await isServiceEnabled(storage, parseConfig({ DEFAULT_ENABLED: 'false' }))).toBe(false);
    expect(await isServiceEnabled(storage, parseConfig({ DEFAULT_ENABLED: 'true' }))).toBe(true);
  });

  it('存储读取异常时回退默认值并记录日志（不是 500）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = {
      get: async () => {
        throw new Error('kv down');
      },
      put: async () => {},
      delete: async () => {},
    };
    expect(await isServiceEnabled(broken, parseConfig({ DEFAULT_ENABLED: 'false' }))).toBe(false);
    expect(errSpy).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 默认关闭时的拦截行为
// ---------------------------------------------------------------------------

describe('服务关闭时的拦截', () => {
  it('/health 仍 200 并报告 enabled:false', async () => {
    const res = await call('/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.enabled).toBe(false);
  });

  it('/proxy 即使带正确 token 也返回 503 service_disabled（开关先于鉴权）', async () => {
    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser', {
      headers: userHeaders,
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(body.error).toBe('service_disabled');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('/echo 与固定路由、未知路径在关闭时都返回 503', async () => {
    for (const path of ['/echo', '/oa/v1/models', '/nope']) {
      const res = await call(path, { headers: userHeaders });
      expect(res.status).toBe(503);
      expect(((await res.json()) as Record<string, unknown>).error).toBe('service_disabled');
    }
  });

  it('关闭时 OPTIONS 预检仍返回 204（浏览器能读到 503 错误内容）', async () => {
    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com', {
      method: 'OPTIONS',
      headers: { 'access-control-request-headers': 'x-token' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('DEFAULT_ENABLED=true 且没有记录时服务默认可用', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })),
    );
    const env = makeEnv({ DEFAULT_ENABLED: 'true' });
    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fzen', { headers: userHeaders }, env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// /admin 管理页
// ---------------------------------------------------------------------------

describe('/admin 管理页', () => {
  it('服务端未配置 ADMIN_TOKEN → 500 admin_token_not_configured', async () => {
    const env = makeEnv({ ADMIN_TOKEN: undefined });
    const res = await call('/admin', {}, env);
    expect(res.status).toBe(500);
    expect(((await res.json()) as Record<string, unknown>).error).toBe('admin_token_not_configured');
  });

  it('没有口令或口令错误 → 401 unauthorized（GET 与 POST 都一样）', async () => {
    const getRes = await call('/admin');
    expect(getRes.status).toBe(401);
    expect(((await getRes.json()) as Record<string, unknown>).error).toBe('unauthorized');

    const wrongRes = await call('/admin', {
      method: 'POST',
      headers: { 'x-admin-token': 'wrong', 'content-type': 'application/x-www-form-urlencoded' },
      body: 'state=on',
    });
    expect(wrongRes.status).toBe(401);
  });

  it('GET /admin 默认返回 JSON 状态（X-Admin-Token 与查询参数都可用）', async () => {
    const viaHeader = await call('/admin', { headers: adminHeaders });
    expect(viaHeader.status).toBe(200);
    const body = (await viaHeader.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.enabled).toBe(false);
    expect(body.defaultEnabled).toBe(false);

    const viaQuery = await call(`/admin?token=${ADMIN_TOKEN}&format=json`);
    expect(viaQuery.status).toBe(200);
    expect(((await viaQuery.json()) as Record<string, unknown>).enabled).toBe(false);
  });

  it('GET /admin 浏览器访问返回中文开关网页，含状态与按钮且禁止缓存', async () => {
    const res = await call(`/admin?token=${ADMIN_TOKEN}`, {
      headers: { accept: 'text/html,application/xhtml+xml' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    const html = await res.text();
    expect(html).toContain('pworker 服务开关');
    expect(html).toContain('已关闭');
    expect(html).toContain('开启服务');
    expect(html).toContain(`name="state" value="on"`);
    expect(html).toContain(`name="token" value="${ADMIN_TOKEN}"`);
  });

  it('POST state=on 开启后 /proxy 可用；再 POST state=off 后又变 503', async () => {
    const env = makeEnv();
    const fetchMock = vi.fn(
      async () => new Response('zen', { status: 200, headers: { 'content-type': 'text/plain' } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const onRes = await call(
      '/admin',
      {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/x-www-form-urlencoded' },
        body: 'state=on',
      },
      env,
    );
    expect(onRes.status).toBe(200);
    const onBody = (await onRes.json()) as Record<string, unknown>;
    expect(onBody.ok).toBe(true);
    expect(onBody.enabled).toBe(true);

    const health = await call('/health', {}, env);
    expect(((await health.json()) as Record<string, unknown>).enabled).toBe(true);

    const proxy = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fzen', { headers: userHeaders }, env);
    expect(proxy.status).toBe(200);
    expect(await proxy.text()).toBe('zen');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const offRes = await call(
      '/admin',
      {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/x-www-form-urlencoded' },
        body: 'state=off',
      },
      env,
    );
    expect(offRes.status).toBe(200);
    expect(((await offRes.json()) as Record<string, unknown>).enabled).toBe(false);

    const blocked = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fzen', { headers: userHeaders }, env);
    expect(blocked.status).toBe(503);
  });

  it('网页表单提交（token 在表单里，浏览器 Accept）返回 303 并带 updated 参数', async () => {
    const env = makeEnv({ STORAGE: fakeKv() });
    const res = await call(
      '/admin',
      {
        method: 'POST',
        headers: { accept: 'text/html', 'content-type': 'application/x-www-form-urlencoded' },
        body: `token=${ADMIN_TOKEN}&state=on`,
      },
      env,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/admin?token=${ADMIN_TOKEN}&updated=on`);

    // 开启后状态页显示「关闭服务」按钮
    const page = await call(
      `/admin?token=${ADMIN_TOKEN}&updated=on`,
      { headers: { accept: 'text/html' } },
      env,
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('已开启');
    expect(html).toContain('关闭服务');
    expect(html).toContain('name="state" value="off"');
    expect(html).toContain('已收到切换为「开启」的请求');
  });

  it('state 缺失或非法 → 400 invalid_param', async () => {
    for (const body of ['', 'state=maybe']) {
      const res = await call('/admin', {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as Record<string, unknown>).error).toBe('invalid_param');
    }
  });

  it('不支持的请求方法 → 405 method_not_allowed', async () => {
    const res = await call('/admin', { method: 'PUT', headers: adminHeaders });
    expect(res.status).toBe(405);
    expect(((await res.json()) as Record<string, unknown>).error).toBe('method_not_allowed');
  });

  it('KV 写入失败 → 500 internal_error（不会谎报成功）', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = makeEnv({
      STORAGE: {
        get: async () => null,
        put: async () => {
          throw new Error('kv write failed');
        },
        delete: async () => {},
      } as unknown as KVNamespace,
    });
    const res = await call(
      '/admin',
      {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/x-www-form-urlencoded' },
        body: 'state=on',
      },
      env,
    );
    expect(res.status).toBe(500);
    expect(((await res.json()) as Record<string, unknown>).error).toBe('internal_error');
  });
});
