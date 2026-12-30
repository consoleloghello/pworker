/**
 * 判断主机名是否命中白名单规则（规则已在 config 阶段转成小写并校验过）。
 * - 精确匹配：api.github.com
 * - 通配符子域：*.example.com 只匹配 a.example.com / a.b.example.com，不匹配 example.com 本身
 */
export function isHostAllowed(hostname: string, rules: string[]): boolean {
  const host = hostname.toLowerCase();
  for (const rule of rules) {
    if (rule === host) return true;
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(1); // ".example.com"
      if (host.length > suffix.length && host.endsWith(suffix)) return true;
    }
  }
  return false;
}
