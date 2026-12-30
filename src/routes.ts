import type { RouteConfig } from './config';
import { CONTROL_PARAMS } from './constants';

/**
 * 在已按前缀长度降序排序的路由表里找匹配项。
 * 匹配规则：pathname === prefix 或以 prefix + "/" 开头（"/oa2" 不会命中 "/oa"）。
 */
export function matchRoute(pathname: string, routes: RouteConfig[]): RouteConfig | null {
  for (const route of routes) {
    if (pathname === route.prefix || pathname.startsWith(`${route.prefix}/`)) {
      return route;
    }
  }
  return null;
}

/**
 * 把客户端请求映射成上游地址：
 * - strip=true（默认）：去掉路由前缀后拼到上游路径上，如 /oa/v1/chat → https://api.openai.com/v1/chat
 * - strip=false：保留完整路径
 * - 上游地址自带的路径（如 https://example.com/base）会作为前缀保留
 * - 查询参数原样保留，但 Worker 控制参数（url/token/strip/mask/replace/setHeader/removeHeader）会被剔除
 */
export function buildUpstreamUrl(route: RouteConfig, requestUrl: URL, strip: boolean): URL {
  const upstream = new URL(route.target.toString());

  const basePath = route.target.pathname.replace(/\/+$/, ''); // "" 或 "/base"
  let suffix = requestUrl.pathname;
  if (strip) {
    suffix = suffix.slice(route.prefix.length); // "" 或 "/v1/chat"
  }
  let path = `${basePath}${suffix}`;
  if (!path.startsWith('/')) path = `/${path}`;
  upstream.pathname = path;

  upstream.search = '';
  for (const [key, value] of requestUrl.searchParams) {
    if (!CONTROL_PARAMS.has(key)) {
      upstream.searchParams.append(key, value);
    }
  }
  return upstream;
}
