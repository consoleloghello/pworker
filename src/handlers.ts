import { extractToken, tokenEquals } from './auth';
import type { ProxyConfig, RouteConfig } from './config';
import { VERSION } from './constants';
import { jsonOk, ProxyError } from './errors';
import { forward } from './proxy';
import { ParamError, parseRewriteOptions, type RewriteOptions } from './rewrite';
import { buildUpstreamUrl } from './routes';
import { isHostAllowed } from './whitelist';

/** 预检请求：不需要 token，直接返回 CORS 允许 */
export function handlePreflight(request: Request): Response {
  const requested = request.headers.get('access-control-request-headers');
  const headers = new Headers();
  headers.set('access-control-allow-origin', '*');
  headers.set('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS');
  headers.set('access-control-allow-headers', requested && requested.trim() ? requested : '*');
  headers.set('access-control-max-age', '86400');
  return new Response(null, { status: 204, headers });
}

/** 健康检查（公开）：始终 200，并在 enabled 字段里报告服务开关当前状态 */
export function handleHealth(enabled: boolean): Response {
  return jsonOk({ name: 'pworker', version: VERSION, ts: new Date().toISOString(), enabled });
}

/** 调试端点（公开）：把收到的请求原样回显 */
export async function handleEcho(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });
  let body = '';
  if (request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null) {
    body = await request.text();
  }
  return jsonOk({
    method: request.method,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    headers,
    body,
  });
}

/** 校验 token：未配置 TOKEN → 500；缺失或不匹配 → 401 */
export function assertAuthorized(request: Request, url: URL, config: ProxyConfig): void {
  if (!config.token) {
    throw new ProxyError(
      500,
      'token_not_configured',
      '服务端未配置 TOKEN：执行 `bunx wrangler secret put TOKEN`（本地调试写入 .dev.vars）',
    );
  }
  const provided = extractToken(request, url);
  if (provided === null || !tokenEquals(provided, config.token)) {
    throw new ProxyError(401, 'unauthorized', '需要提供有效 token：请求头 X-Token，或查询参数 ?token=');
  }
}

function parseRewrite(url: URL): RewriteOptions {
  try {
    return parseRewriteOptions(url.searchParams);
  } catch (err) {
    if (err instanceof ParamError) {
      throw new ProxyError(400, 'invalid_param', err.message);
    }
    throw err;
  }
}

function buildProxyUpstream(rawUrl: string | null, config: ProxyConfig): URL {
  if (!rawUrl || !rawUrl.trim()) {
    throw new ProxyError(
      400,
      'missing_url',
      '缺少 url 查询参数。用法：/proxy?url=https%3A%2F%2Fapi.github.com%2Fuser（目标地址需要 URL 编码整段传入）',
    );
  }
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    throw new ProxyError(400, 'invalid_url', `url 不是合法的绝对地址：${rawUrl}`);
  }
  if (target.protocol !== 'https:') {
    throw new ProxyError(400, 'invalid_url', `只允许 https:// 上游，收到：${target.protocol}`);
  }
  if (target.username || target.password) {
    throw new ProxyError(400, 'invalid_url', '上游地址不允许携带用户名/密码');
  }
  const upstream = new URL(target.toString());

  if (!config.allowAllHosts && !isHostAllowed(upstream.hostname, config.allowHosts)) {
    const hint =
      config.allowHosts.length === 0
        ? '当前 ALLOW_HOSTS 为空（未配置时拒绝一切 /proxy 请求）'
        : `当前白名单：${config.allowHosts.join(', ')}`;
    throw new ProxyError(
      403,
      'host_not_allowed',
      `${upstream.hostname} 不在 ALLOW_HOSTS 白名单内。${hint}。如需访问请把它加入 wrangler.toml 的 ALLOW_HOSTS`,
    );
  }
  return upstream;
}

export interface HandlerResult {
  response: Response;
  upstreamHost: string;
  retries: number;
}

/** /proxy?url=...：任意白名单内主机的转发（不注入 UPSTREAM_KEY） */
export async function handleProxy(request: Request, url: URL, config: ProxyConfig): Promise<HandlerResult> {
  const upstreamUrl = buildProxyUpstream(url.searchParams.get('url'), config);
  const rewrite = parseRewrite(url);
  const { response, retries } = await forward(request, config, rewrite, {
    upstreamUrl,
    injectUpstreamKey: false,
  });
  return { response, upstreamHost: upstreamUrl.host, retries };
}

/** 固定上游路由（如 /oa/*）：剥离前缀转发，按路由配置注入 UPSTREAM_KEY */
export async function handleFixedRoute(
  request: Request,
  url: URL,
  config: ProxyConfig,
  route: RouteConfig,
): Promise<HandlerResult> {
  const rewrite = parseRewrite(url);
  const upstreamUrl = buildUpstreamUrl(route, url, route.strip);
  const { response, retries } = await forward(request, config, rewrite, {
    upstreamUrl,
    injectUpstreamKey: route.inject,
  });
  return { response, upstreamHost: upstreamUrl.host, retries };
}
