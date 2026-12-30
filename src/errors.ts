/** Worker 自己产生的、带 HTTP 状态码的业务错误，统一渲染成 JSON 错误体 */
export class ProxyError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: string;

  constructor(status: number, code: string, detail?: string) {
    super(code);
    this.name = 'ProxyError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

/** 给响应头补上 CORS（上游已经带了的话保留上游的值，不做覆盖） */
export function applyCors(headers: Headers): void {
  if (!headers.has('access-control-allow-origin')) {
    headers.set('access-control-allow-origin', '*');
  }
  if (!headers.has('access-control-expose-headers')) {
    headers.set('access-control-expose-headers', '*');
  }
}

function jsonResponse(payload: Record<string, unknown>, status: number): Response {
  const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' });
  applyCors(headers);
  return new Response(JSON.stringify(payload), { status, headers });
}

/** 统一错误体：{ ok: false, error: "<错误码>", detail?: "<人话说明>" } */
export function jsonError(status: number, error: string, detail?: string): Response {
  const payload: Record<string, unknown> = { ok: false, error };
  if (detail) payload.detail = detail;
  return jsonResponse(payload, status);
}

/** 成功响应：{ ok: true, ...data } */
export function jsonOk(data: Record<string, unknown>, status = 200): Response {
  return jsonResponse({ ok: true, ...data }, status);
}
