import { describe, expect, it } from 'vitest';
import { extractToken, tokenEquals } from '../src/auth';

describe('extractToken', () => {
  const url = new URL('https://proxy.test/proxy?url=https%3A%2F%2Fapi.github.com');

  it('从 X-Token 头读取（会去掉首尾空白）', () => {
    const req = new Request('https://proxy.test/proxy', { headers: { 'x-token': '  abc  ' } });
    expect(extractToken(req, url)).toBe('abc');
  });

  it('从 ?token= 读取', () => {
    const req = new Request('https://proxy.test/proxy');
    expect(extractToken(req, new URL('https://proxy.test/proxy?token=query-token'))).toBe('query-token');
  });

  it('请求头优先级高于查询参数', () => {
    const req = new Request('https://proxy.test/proxy', { headers: { 'x-token': 'header-token' } });
    expect(extractToken(req, new URL('https://proxy.test/proxy?token=query-token'))).toBe('header-token');
  });

  it('都没有时返回 null', () => {
    const req = new Request('https://proxy.test/proxy');
    expect(extractToken(req, url)).toBeNull();
  });

  it('空字符串视为未提供', () => {
    const req = new Request('https://proxy.test/proxy', { headers: { 'x-token': '   ' } });
    expect(extractToken(req, url)).toBeNull();
  });
});

describe('tokenEquals', () => {
  it('相同返回 true，不同返回 false', () => {
    expect(tokenEquals('secret', 'secret')).toBe(true);
    expect(tokenEquals('secret', 'secreT')).toBe(false);
    expect(tokenEquals('secret', 'secret ')).toBe(false);
    expect(tokenEquals('secret', 'secre')).toBe(false);
    expect(tokenEquals('', '')).toBe(true);
  });

  it('支持多字节字符', () => {
    expect(tokenEquals('令牌🎉', '令牌🎉')).toBe(true);
    expect(tokenEquals('令牌🎉', '令牌🎊')).toBe(false);
  });
});
