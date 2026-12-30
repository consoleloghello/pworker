import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';

const BASE = 'https://proxy.test';
const TOKEN = 'unit-test-auth-value';
const ctx = {} as ExecutionContext;

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    TOKEN,
    UPSTREAM_KEY: 'unit-test-upstream-value',
    ALLOW_HOSTS: 'api.github.com, *.example.com',
    ROUTES: JSON.stringify({
      '/oa': 'https://api.openai.com',
      '/base': 'https://base.example.com/v1',
    }),
    TIMEOUT_MS: '30000',
    DELETE_HEADERS: 'cookie,referer',
    ...overrides,
  };
}

async function call(path: string, init: RequestInit = {}, env: Env = makeEnv()): Promise<Response> {
  const request = new Request(BASE + path, init);
  return worker.fetch(request, env, ctx);
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { 'x-token': TOKEN, ...extra };
}

type FetchHandler = (url: string, init: RequestInit) => Response | Promise<Response>;

function mockFetch(handler: FetchHandler) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init ?? {});
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function jsonUpstream(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    ...init,
    headers: { 'content-type': 'application/json; charset=utf-8', ...(init.headers as Record<string, string> | undefined) },
  });
}

function headerValue(init: RequestInit, name: string): string | null {
  return new Headers(init.headers).get(name);
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 公开端点
// ---------------------------------------------------------------------------

describe('公开端点', () => {
  it('GET /health 无需 token，返回 ok 与版本号，带 CORS 头', async () => {
    const res = await call('/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.name).toBe('pworker');
    expect(typeof body.version).toBe('string');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('POST /echo 原样回显方法、头、查询参数与 body', async () => {
    const res = await call('/echo?foo=bar&x=1', {
      method: 'POST',
      headers: { 'x-custom': 'abc', 'content-type': 'text/plain' },
      body: 'hello=1',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      method: string;
      query: Record<string, string>;
      headers: Record<string, string>;
      body: string;
    };
    expect(body.ok).toBe(true);
    expect(body.method).toBe('POST');
    expect(body.query).toEqual({ foo: 'bar', x: '1' });
    expect(body.headers['x-custom']).toBe('abc');
    expect(body.body).toBe('hello=1');
  });

  it('OPTIONS 预检在鉴权之前处理，返回 204 与 CORS 允许头', async () => {
    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com', {
      method: 'OPTIONS',
      headers: { 'access-control-request-headers': 'x-token, content-type' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-methods')).toContain('POST');
    expect(res.headers.get('access-control-allow-headers')).toBe('x-token, content-type');
  });

  it('预检没有 Access-Control-Request-Headers 时允许所有头', async () => {
    const res = await call('/proxy', { method: 'OPTIONS' });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-headers')).toBe('*');
  });
});

// ---------------------------------------------------------------------------
// 鉴权与配置错误
// ---------------------------------------------------------------------------

describe('鉴权', () => {
  it('缺失 token 返回 401 unauthorized 统一 JSON 错误体', async () => {
    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser');
    expect(res.status).toBe(401);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(body.error).toBe('unauthorized');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('错误 token 返回 401', async () => {
    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser', {
      headers: { 'x-token': 'wrong' },
    });
    expect(res.status).toBe(401);
  });

  it('未知路径也要先鉴权', async () => {
    const res = await call('/nope');
    expect(res.status).toBe(401);
  });

  it('X-Token 头与 ?token= 都可用，且请求头优先', async () => {
    const fn = mockFetch(() => jsonUpstream({ ok: true }));

    const resQuery = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser&token=' + TOKEN);
    expect(resQuery.status).toBe(200);

    const resHeader = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser&token=wrong', {
      headers: { 'x-token': TOKEN },
    });
    expect(resHeader.status).toBe(200);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('服务端未配置 TOKEN 时受保护路径返回 500 token_not_configured', async () => {
    const res = await call(
      '/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser',
      { headers: { 'x-token': TOKEN } },
      makeEnv({ TOKEN: undefined }),
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe('token_not_configured');
  });

  it('配置有误会返回 500 invalid_config（含 /health）', async () => {
    const res = await call('/health', {}, makeEnv({ ROUTES: '{bad json' }));
    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe('invalid_config');
  });

  it('已鉴权但未知路径返回 404 not_found', async () => {
    const res = await call('/nope', { headers: authHeaders() });
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe('not_found');
  });
});

// ---------------------------------------------------------------------------
// /proxy：参数校验与白名单
// ---------------------------------------------------------------------------

describe('/proxy 参数校验与白名单', () => {
  it('缺少 url 参数返回 400 missing_url', async () => {
    const res = await call('/proxy', { headers: authHeaders() });
    expect(res.status).toBe(400);
    expect(((await res.json()) as Record<string, unknown>).error).toBe('missing_url');
  });

  it('url 无法解析返回 400 invalid_url', async () => {
    const res = await call('/proxy?url=not-a-url', { headers: authHeaders() });
    expect(res.status).toBe(400);
    expect(((await res.json()) as Record<string, unknown>).error).toBe('invalid_url');
  });

  it('http 协议返回 400 invalid_url', async () => {
    const res = await call('/proxy?url=http%3A%2F%2Fapi.github.com%2Fuser', { headers: authHeaders() });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe('invalid_url');
    expect(String(body.detail)).toContain('https');
  });

  it('携带用户名密码的 url 被拒绝', async () => {
    const res = await call('/proxy?url=https%3A%2F%2Fuser%3Apass%40api.github.com%2F', {
      headers: authHeaders(),
    });
    expect(res.status).toBe(400);
  });

  it('不在白名单的主机返回 403 host_not_allowed', async () => {
    const res = await call('/proxy?url=https%3A%2F%2Fevil.com%2Fx', { headers: authHeaders() });
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe('host_not_allowed');
    expect(String(body.detail)).toContain('evil.com');
  });

  it('白名单为空时拒绝一切 /proxy，但仍允许固定路由', async () => {
    const env = makeEnv({ ALLOW_HOSTS: '' });
    const resProxy = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser', { headers: authHeaders() }, env);
    expect(resProxy.status).toBe(403);

    mockFetch(() => jsonUpstream({ id: 'ok' }));
    const resRoute = await call('/oa/v1/chat', { headers: authHeaders() }, env);
    expect(resRoute.status).toBe(200);
  });

  it('ALLOW_HOSTS="*" 放行任意 https 主机', async () => {
    const fn = mockFetch(() => jsonUpstream({ any: true }));
    const res = await call('/proxy?url=https%3A%2F%2Fanything.test%2Fpath', { headers: authHeaders() }, makeEnv({ ALLOW_HOSTS: '*' }));
    expect(res.status).toBe(200);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn.mock.calls[0]?.[0]).toBe('https://anything.test/path');
  });

  it('通配符子域可访问，根域不可访问', async () => {
    const fn = mockFetch(() => jsonUpstream({}));
    const ok = await call('/proxy?url=https%3A%2F%2Fa.b.example.com%2Fx', { headers: authHeaders() });
    expect(ok.status).toBe(200);
    const apex = await call('/proxy?url=https%3A%2F%2Fexample.com%2Fx', { headers: authHeaders() });
    expect(apex.status).toBe(403);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('改写参数格式错误返回 400 invalid_param', async () => {
    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser&replace=noarrow', {
      headers: authHeaders(),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe('invalid_param');
  });
});

// ---------------------------------------------------------------------------
// 转发行为：/proxy
// ---------------------------------------------------------------------------

describe('/proxy 转发行为', () => {
  it('透传方法、路径与上游查询串，替换为上游响应', async () => {
    const fn = mockFetch(
      () =>
        new Response(JSON.stringify({ hello: 'world' }), {
          status: 201,
          headers: {
            'content-type': 'application/json',
            'x-upstream': 'yes',
            'set-cookie': 'a=1; Path=/',
          },
        }),
    );

    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser%3Fx%3D1%26y%3D2', {
      headers: authHeaders(),
    });

    expect(res.status).toBe(201);
    expect(res.headers.get('x-upstream')).toBe('yes');
    expect(res.headers.get('set-cookie')).toBe('a=1; Path=/');
    expect(res.headers.get('access-control-allow-origin')).toBe('*'); // 自动补 CORS
    expect(await res.json()).toEqual({ hello: 'world' });

    expect(fn).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toBe('https://api.github.com/user?x=1&y=2');
    expect(init.redirect).toBe('manual');
  });

  it('请求头：透传客户端头、剔除逐跳头/X-Token/DELETE_HEADERS，/proxy 不注入 UPSTREAM_KEY', async () => {
    const fn = mockFetch(() => jsonUpstream({}));
    await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser', {
      headers: {
        ...authHeaders(),
        authorization: 'Bearer client-own-key',
        cookie: 'c=1',
        referer: 'https://ref.test',
        'x-keep': 'ok',
        connection: 'x-remove-me',
        'x-remove-me': 'should-be-gone',
      },
    });

    const [calledUrl, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toBe('https://api.github.com/user');
    expect(headerValue(init, 'x-token')).toBeNull();
    expect(headerValue(init, 'cookie')).toBeNull();
    expect(headerValue(init, 'referer')).toBeNull();
    expect(headerValue(init, 'connection')).toBeNull();
    expect(headerValue(init, 'x-remove-me')).toBeNull();
    expect(headerValue(init, 'x-keep')).toBe('ok');
    // /proxy 不注入 UPSTREAM_KEY：客户端自己的 Authorization 原样透传
    expect(headerValue(init, 'authorization')).toBe('Bearer client-own-key');
  });

  it('POST body 透传给上游', async () => {
    const fn = mockFetch(async (_url, init) => {
      const body = await new Response(init.body as ReadableStream).text();
      return jsonUpstream({ received: body });
    });

    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fgraphql', {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: '{"query":"{ viewer { login } }"}',
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: '{"query":"{ viewer { login } }"}' });
    const [, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('POST');
  });

  it('上游已带 access-control-allow-origin 时保留上游的值', async () => {
    mockFetch(
      () =>
        new Response('{}', {
          headers: { 'content-type': 'application/json', 'access-control-allow-origin': 'https://app.test' },
        }),
    );
    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser', { headers: authHeaders() });
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.test');
  });

  it('上游 3xx 原样返回（不自动跟随重定向）', async () => {
    mockFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://not-allowed.test/secret' },
        }),
    );
    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser', { headers: authHeaders() });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://not-allowed.test/secret');
  });

  it('204 无响应体时正常返回', async () => {
    mockFetch(() => new Response(null, { status: 204 }));
    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser', {
      method: 'DELETE',
      headers: authHeaders(),
    });
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 固定上游路由
// ---------------------------------------------------------------------------

describe('固定上游路由', () => {
  it('剥离前缀、保留上游自带路径与普通查询参数、剔除控制参数、注入 UPSTREAM_KEY', async () => {
    const fn = mockFetch(async (_url, init) => {
      const body =
        init.body !== null && init.body !== undefined
          ? await new Response(init.body as ReadableStream).text()
          : '';
      return jsonUpstream({ id: 'resp-id', echo: body });
    });

    const res = await call(
      `/oa/v1/chat/completions?foo=bar&token=${TOKEN}&strip=user.token`,
      {
        method: 'POST',
        headers: authHeaders({
          authorization: 'Bearer client-key',
          'content-type': 'application/json',
        }),
        body: '{"model":"x"}',
      },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'resp-id', echo: '{"model":"x"}' });

    const [calledUrl, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toBe('https://api.openai.com/v1/chat/completions?foo=bar');
    expect(headerValue(init, 'authorization')).toBe('Bearer unit-test-upstream-value');
    expect(headerValue(init, 'x-token')).toBeNull();
    expect(init.method).toBe('POST');
  });

  it('路由目标带基础路径时正确拼接', async () => {
    const fn = mockFetch(() => jsonUpstream({}));
    await call('/base/models', { headers: authHeaders() });
    expect(fn.mock.calls[0]?.[0]).toBe('https://base.example.com/v1/models');
  });

  it('没有 UPSTREAM_KEY 时不覆盖客户端的 Authorization', async () => {
    const fn = mockFetch(() => jsonUpstream({}));
    await call(
      '/oa/v1/chat',
      { headers: authHeaders({ authorization: 'Bearer client-key' }) },
      makeEnv({ UPSTREAM_KEY: undefined }),
    );
    const [, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(headerValue(init, 'authorization')).toBe('Bearer client-key');
  });

  it('路由可配置 inject:false 关闭注入', async () => {
    const fn = mockFetch(() => jsonUpstream({}));
    const env = makeEnv({
      ROUTES: JSON.stringify({ '/plain': { target: 'https://plain.example.com', inject: false } }),
    });
    await call('/plain/x', { headers: authHeaders({ authorization: 'Bearer client-key' }) }, env);
    const [, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(headerValue(init, 'authorization')).toBe('Bearer client-key');
  });

  it('路由可配置 strip:false 保留完整路径', async () => {
    const fn = mockFetch(() => jsonUpstream({}));
    const env = makeEnv({
      ROUTES: JSON.stringify({ '/raw': { target: 'https://raw.example.com', strip: false } }),
    });
    await call('/raw/a/b?q=1', { headers: authHeaders() }, env);
    expect(fn.mock.calls[0]?.[0]).toBe('https://raw.example.com/raw/a/b?q=1');
  });
});

// ---------------------------------------------------------------------------
// 流式与响应改写
// ---------------------------------------------------------------------------

describe('流式透传与响应改写', () => {
  it('无改写参数时流式透传 SSE（保留 content-type 与 accept-encoding）', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"delta":"he"}\n\n'));
        controller.enqueue(encoder.encode('data: {"delta":"llo"}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    const fn = mockFetch(
      () =>
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
        }),
    );

    const res = await call('/oa/v1/chat/completions', {
      method: 'POST',
      headers: authHeaders({ 'accept-encoding': 'gzip, br' }),
      body: '{}',
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(await res.text()).toBe(
      'data: {"delta":"he"}\n\ndata: {"delta":"llo"}\n\ndata: [DONE]\n\n',
    );

    const [, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(headerValue(init, 'accept-encoding')).toBe('gzip, br'); // 流式模式保留
  });

  it('带 strip/mask/replace 时缓冲改写响应体，且去掉 accept-encoding 与 content-encoding', async () => {
    const fn = mockFetch(
      () =>
        new Response(
          JSON.stringify({
            user: { name: 'bob', token: 'abc' },
            note: 'hi foo',
            list: [{ secret: 1 }, { secret: 2 }],
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json', 'content-encoding': 'identity' },
          },
        ),
    );

    const query = new URLSearchParams();
    query.set('url', 'https://api.github.com/user');
    query.set('strip', 'user.token,list.0.secret');
    query.set('mask', 'user.name');
    query.set('replace', 'foo→bar');

    const res = await call(`/proxy?${query.toString()}`, {
      headers: authHeaders({ 'accept-encoding': 'gzip' }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(await res.json()).toEqual({
      user: { name: '***' },
      note: 'hi bar',
      list: [{}, { secret: 2 }],
    });

    const [, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(headerValue(init, 'accept-encoding')).toBeNull(); // 缓冲模式要求 identity
  });

  it('setHeader / removeHeader 改写响应头（不需要缓冲 body）', async () => {
    mockFetch(
      () =>
        new Response('plain', {
          status: 200,
          headers: {
            'content-type': 'text/plain',
            'set-cookie': 's=1',
            'x-old': 'old',
            'x-keep': 'keep',
          },
        }),
    );

    const query = new URLSearchParams();
    query.set('url', 'https://api.github.com/user');
    query.append('setHeader', 'X-New: hello');
    query.append('setHeader', 'X-Keep: overridden');
    query.set('removeHeader', 'Set-Cookie');

    const res = await call(`/proxy?${query.toString()}`, { headers: authHeaders() });

    expect(res.status).toBe(200);
    expect(res.headers.get('x-new')).toBe('hello');
    expect(res.headers.get('x-keep')).toBe('overridden');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('x-old')).toBe('old');
    expect(await res.text()).toBe('plain');
  });

  it('非 JSON 响应上的 strip/mask 被忽略，replace 仍生效', async () => {
    mockFetch(() => new Response('<h1>foo</h1>', { headers: { 'content-type': 'text/html' } }));
    const query = new URLSearchParams();
    query.set('url', 'https://api.github.com/user');
    query.set('strip', 'anything');
    query.set('replace', 'foo→bar');

    const res = await call(`/proxy?${query.toString()}`, { headers: authHeaders() });
    expect(await res.text()).toBe('<h1>bar</h1>');
  });
});

// ---------------------------------------------------------------------------
// 超时与重试
// ---------------------------------------------------------------------------

describe('超时与重试', () => {
  it('POST 超时返回 504 timeout 且不重试', async () => {
    const fn = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    });
    vi.stubGlobal('fetch', fn);

    const startedAt = Date.now();
    const res = await call(
      '/oa/v1/chat',
      { method: 'POST', headers: authHeaders(), body: '{}' },
      makeEnv({ TIMEOUT_MS: '1000' }),
    );
    const elapsed = Date.now() - startedAt;

    expect(res.status).toBe(504);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe('timeout');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(elapsed).toBeGreaterThanOrEqual(900);
  });

  it('GET 网络错误重试 2 次后成功（共 3 次请求）', async () => {
    let calls = 0;
    const fn = vi.fn(async () => {
      calls += 1;
      if (calls < 3) throw new TypeError('network down');
      return jsonUpstream({ recovered: true });
    });
    vi.stubGlobal('fetch', fn);

    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser', { headers: authHeaders() });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ recovered: true });
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('GET 网络错误重试耗尽后返回 502 upstream_error', async () => {
    const fn = vi.fn(async () => {
      throw new TypeError('network down');
    });
    vi.stubGlobal('fetch', fn);

    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser', { headers: authHeaders() });

    expect(res.status).toBe(502);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe('upstream_error');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('GET 遇到上游 5xx 不重试', async () => {
    const fn = mockFetch(() => new Response('bad gateway', { status: 502 }));
    const res = await call('/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser', { headers: authHeaders() });
    expect(res.status).toBe(502);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
