import { describe, expect, it } from 'vitest';
import { isHostAllowed } from '../src/whitelist';

describe('isHostAllowed', () => {
  const rules = ['api.github.com', '*.example.com'];

  it('精确匹配主机名（大小写不敏感）', () => {
    expect(isHostAllowed('api.github.com', rules)).toBe(true);
    expect(isHostAllowed('API.GitHub.COM', rules)).toBe(true);
    expect(isHostAllowed('github.com', rules)).toBe(false);
    expect(isHostAllowed('api.github.com.evil.com', rules)).toBe(false);
  });

  it('通配符匹配子域（含多级子域），不匹配根域', () => {
    expect(isHostAllowed('a.example.com', rules)).toBe(true);
    expect(isHostAllowed('a.b.example.com', rules)).toBe(true);
    expect(isHostAllowed('example.com', rules)).toBe(false);
  });

  it('通配符不会匹配后缀相似的伪造域名', () => {
    expect(isHostAllowed('badexample.com', rules)).toBe(false);
    expect(isHostAllowed('example.com.attacker.net', rules)).toBe(false);
  });

  it('空规则列表拒绝一切', () => {
    expect(isHostAllowed('api.github.com', [])).toBe(false);
  });
});
