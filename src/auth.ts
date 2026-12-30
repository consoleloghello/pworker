/** 鉴权请求头名称（在 Headers 里一律小写） */
export const TOKEN_HEADER = 'x-token';

/**
 * 从请求中提取 token：优先 X-Token 请求头，其次 ?token= 查询参数。
 * 返回 null 表示没有提供。
 */
export function extractToken(request: Request, url: URL): string | null {
  const header = request.headers.get(TOKEN_HEADER);
  if (header && header.trim()) return header.trim();
  const query = url.searchParams.get('token');
  if (query && query.trim()) return query.trim();
  return null;
}

/**
 * 常量时间风格的字符串比较：逐字节异或累加，避免按内容提前返回。
 * （长度差异会通过 diff 初始值体现）
 */
export function tokenEquals(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}
