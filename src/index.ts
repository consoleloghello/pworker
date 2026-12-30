import { handleAdmin } from './admin';
import { ConfigError, getConfig } from './config';
import type { Env } from './env';
import { applyCors, jsonError, ProxyError } from './errors';
import {
  assertAuthorized,
  handleEcho,
  handleFixedRoute,
  handleHealth,
  handlePreflight,
  handleProxy,
} from './handlers';
import { matchRoute } from './routes';
import { createStorage } from './storage';
import { isServiceEnabled } from './switch';

interface LogExtra {
  kind: string;
  upstreamHost?: string;
  upstreamStatus?: number;
  retries?: number;
  error?: string;
}

interface RouteResult {
  response: Response;
  extra: LogExtra;
}

async function route(request: Request, env: Env, url: URL): Promise<RouteResult> {
  // 浏览器预检请求不携带自定义头，必须在鉴权之前处理
  if (request.method === 'OPTIONS') {
    return { response: handlePreflight(request), extra: { kind: 'preflight' } };
  }

  const pathname = url.pathname;
  const config = getConfig(env);
  const storage = createStorage(env);

  // 管理后台：一键开关（不受开关状态影响，关闭时也能用它重新开启）
  if (pathname === '/admin') {
    const response = await handleAdmin(request, url, config, storage);
    return { response, extra: { kind: 'admin' } };
  }

  // 健康检查始终可用，并在响应里报告服务开关状态
  if (pathname === '/health') {
    const enabled = await isServiceEnabled(storage, config);
    return { response: handleHealth(enabled), extra: { kind: 'health' } };
  }

  // 一键开关：关闭时除 /health、/admin 外全部直接返回 503（先于鉴权）
  if (!(await isServiceEnabled(storage, config))) {
    throw new ProxyError(
      503,
      'service_disabled',
      '服务当前已关闭：请管理员打开 /admin 页面一键开启',
    );
  }

  // 公开端点
  if (pathname === '/echo') {
    return { response: await handleEcho(request), extra: { kind: 'echo' } };
  }

  // 以下全部需要 token
  assertAuthorized(request, url, config);

  if (pathname === '/proxy') {
    const { response, upstreamHost, retries } = await handleProxy(request, url, config);
    return {
      response,
      extra: { kind: 'proxy', upstreamHost, upstreamStatus: response.status, retries },
    };
  }

  const matched = matchRoute(pathname, config.routes);
  if (matched) {
    const { response, upstreamHost, retries } = await handleFixedRoute(request, url, config, matched);
    return {
      response,
      extra: {
        kind: `route:${matched.prefix}`,
        upstreamHost,
        upstreamStatus: response.status,
        retries,
      },
    };
  }

  throw new ProxyError(
    404,
    'not_found',
    `未知路径 ${pathname}。可用：/health、/echo、/proxy?url=，以及 ROUTES 里配置的固定路由`,
  );
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const startedAt = Date.now();
    const url = new URL(request.url);

    let response: Response;
    let extra: LogExtra = { kind: 'error' };

    try {
      const result = await route(request, env, url);
      response = result.response;
      extra = result.extra;
    } catch (err) {
      if (err instanceof ConfigError) {
        response = jsonError(500, 'invalid_config', err.message);
        extra = { kind: 'config-error', error: 'invalid_config' };
      } else if (err instanceof ProxyError) {
        response = jsonError(err.status, err.code, err.detail);
        extra = { kind: 'worker-error', error: err.code };
      } else {
        console.error('unhandled error:', err instanceof Error ? (err.stack ?? err.message) : String(err));
        response = jsonError(500, 'internal_error', err instanceof Error ? err.message : String(err));
        extra = { kind: 'internal-error', error: 'internal_error' };
      }
    }

    // 保证所有返回给客户端的响应都带 CORS 头（上游已自带则保留上游的值）
    try {
      applyCors(response.headers);
    } catch {
      const headers = new Headers(response.headers);
      applyCors(headers);
      response = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    // 结构化请求日志：不记录查询串，避免把 ?token= 写进日志
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        method: request.method,
        path: url.pathname,
        status: response.status,
        ms: Date.now() - startedAt,
        ...extra,
      }),
    );

    return response;
  },
} satisfies ExportedHandler<Env>;
