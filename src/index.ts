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

  // 公开端点
  if (pathname === '/health') {
    return { response: handleHealth(), extra: { kind: 'health' } };
  }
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
