import { TOKEN_HEADER } from './auth';
import type { ProxyConfig } from './config';
import { HOP_BY_HOP_HEADERS } from './constants';
import { ProxyError } from './errors';
import { type RewriteOptions, rewriteBody } from './rewrite';

/** GET 请求失败时的重试退避（毫秒）：最多重试 2 次 */
const RETRY_DELAYS_MS = [200, 500];

/** 这些状态码不允许带响应体 */
const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 从 Headers 里删掉逐跳头，以及 Connection 头里点名列出的额外逐跳头 */
export function stripHopByHop(headers: Headers): void {
  const connection = headers.get('connection');
  if (connection) {
    for (const name of connection.split(',')) {
      const trimmed = name.trim();
      if (trimmed) headers.delete(trimmed);
    }
  }
  for (const name of HOP_BY_HOP_HEADERS) {
    headers.delete(name);
  }
}

export interface ForwardHeaderOptions {
  /** 是否注入全局 UPSTREAM_KEY（仅固定上游路由为 true） */
  injectUpstreamKey: boolean;
  /** 缓冲改写时需要上游返回 identity 编码，因此去掉 accept-encoding */
  removeAcceptEncoding: boolean;
}

/** 构造转发给上游的请求头 */
export function buildForwardHeaders(request: Request, config: ProxyConfig, options: ForwardHeaderOptions): Headers {
  const headers = new Headers(request.headers);
  stripHopByHop(headers);
  headers.delete('host');
  // 让运行时按实际 body 计算长度
  headers.delete('content-length');
  // Worker 自己的鉴权头绝不外泄给上游
  headers.delete(TOKEN_HEADER);
  for (const name of config.deleteHeaders) {
    headers.delete(name);
  }
  if (options.removeAcceptEncoding) {
    headers.delete('accept-encoding');
  }
  if (options.injectUpstreamKey && config.upstreamKey) {
    headers.set('authorization', `Bearer ${config.upstreamKey}`);
  }
  return headers;
}

export interface FetchUpstreamOptions {
  url: URL;
  method: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  timeoutMs: number;
  /** 最多重试次数（仅 GET 会传 2，其余传 0） */
  maxRetries: number;
  clientSignal: AbortSignal;
}

export interface FetchUpstreamResult {
  response: Response;
  retries: number;
}

/**
 * 请求上游：
 * - 每次尝试独立超时（只覆盖到收到响应头为止，之后流式转发不再计时）
 * - 超时 / 网络错误时按 maxRetries 重试，退避 200ms → 500ms
 * - redirect: "manual" —— 不跟随重定向，3xx 原样返回客户端（避免被 302 绕过主机白名单）
 */
export async function fetchUpstream(options: FetchUpstreamOptions): Promise<FetchUpstreamResult> {
  let lastError: ProxyError | null = null;

  for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
    if (attempt > 0) {
      const delay = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)] ?? 500;
      await sleep(delay);
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs);
    const onClientAbort = () => controller.abort();

    if (options.clientSignal.aborted) controller.abort();
    else options.clientSignal.addEventListener('abort', onClientAbort, { once: true });

    try {
      const init: RequestInit = {
        method: options.method,
        headers: options.headers,
        signal: controller.signal,
        redirect: 'manual',
      };
      if (options.body !== null && options.method !== 'GET' && options.method !== 'HEAD') {
        init.body = options.body;
      }
      const response = await fetch(options.url.toString(), init);
      return { response, retries: attempt };
    } catch (err) {
      if (options.clientSignal.aborted) {
        throw new ProxyError(499, 'client_aborted', '客户端已断开连接');
      }
      if (timedOut) {
        lastError = new ProxyError(504, 'timeout', `上游在 ${options.timeoutMs}ms 内未响应：${options.url.host}`);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        lastError = new ProxyError(502, 'upstream_error', `请求上游失败：${message}`);
      }
      // 还有重试机会时会继续下一轮循环
    } finally {
      clearTimeout(timer);
      options.clientSignal.removeEventListener('abort', onClientAbort);
    }
  }

  throw lastError ?? new ProxyError(502, 'upstream_error', '请求上游失败');
}

/**
 * 把上游响应包装成返回给客户端的 Response：
 * - 保留上游响应头，仅剔除逐跳头与 content-length
 * - 应用响应头改写（setHeader / removeHeader）
 * - 无 body 改写时原样流式透传；有 body 改写时缓冲后改写
 */
export async function buildResponse(upstream: Response, method: string, rewrite: RewriteOptions): Promise<Response> {
  const headers = new Headers(upstream.headers);
  stripHopByHop(headers);
  headers.delete('content-length');
  for (const name of rewrite.removeHeader) headers.delete(name);
  for (const { name, value } of rewrite.setHeader) headers.set(name, value);

  const { status, statusText } = upstream;
  if (NULL_BODY_STATUS.has(status)) {
    return new Response(null, { status, statusText, headers });
  }

  const shouldRewriteBody = rewrite.hasBodyRewrite && method !== 'HEAD' && upstream.body !== null;
  if (!shouldRewriteBody) {
    return new Response(upstream.body, { status, statusText, headers });
  }

  // 缓冲改写：上游已被要求返回 identity 编码（转发了无 accept-encoding 的请求），这里再保险删掉 content-encoding
  headers.delete('content-encoding');
  const contentType = upstream.headers.get('content-type') ?? '';
  const originalText = await upstream.text();
  const { text } = rewriteBody(originalText, contentType, rewrite);
  return new Response(text, { status, statusText, headers });
}

export interface ForwardTarget {
  upstreamUrl: URL;
  /** 是否注入全局 UPSTREAM_KEY */
  injectUpstreamKey: boolean;
}

export interface ForwardResult {
  response: Response;
  retries: number;
}

/** 完整执行一次代理转发：构造头 → 请求上游（带超时/重试）→ 包装响应 */
export async function forward(
  request: Request,
  config: ProxyConfig,
  rewrite: RewriteOptions,
  target: ForwardTarget,
): Promise<ForwardResult> {
  const method = request.method.toUpperCase();
  // HEAD 没有 body 可改；有 body 改写时走缓冲模式
  const buffered = rewrite.hasBodyRewrite && method !== 'HEAD';

  const headers = buildForwardHeaders(request, config, {
    injectUpstreamKey: target.injectUpstreamKey,
    removeAcceptEncoding: buffered,
  });

  const hasRequestBody = method !== 'GET' && method !== 'HEAD';
  const body = hasRequestBody ? request.body : null;
  // 仅 GET 幂等，允许在超时/网络错误时重试
  const maxRetries = method === 'GET' ? 2 : 0;

  const result = await fetchUpstream({
    url: target.upstreamUrl,
    method,
    headers,
    body,
    timeoutMs: config.timeoutMs,
    maxRetries,
    clientSignal: request.signal,
  });

  const response = await buildResponse(result.response, method, rewrite);
  return { response, retries: result.retries };
}
