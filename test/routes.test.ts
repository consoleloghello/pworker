import { describe, expect, it } from 'vitest';
import { parseRoutes } from '../src/config';
import { buildUpstreamUrl, matchRoute } from '../src/routes';

const routes = parseRoutes(
  JSON.stringify({
    '/oa': 'https://api.openai.com',
    '/gh': { target: 'https://api.github.com', strip: true },
    '/raw': { target: 'https://raw.example.com', strip: false },
    '/base': 'https://base.example.com/v1',
  }),
);

describe('matchRoute', () => {
  it('匹配前缀本身与带子路径的请求', () => {
    expect(matchRoute('/oa', routes)?.prefix).toBe('/oa');
    expect(matchRoute('/oa/v1/chat', routes)?.prefix).toBe('/oa');
  });

  it('不匹配相似前缀，避免 /oa2 命中 /oa', () => {
    expect(matchRoute('/oa2/v1', routes)).toBeNull();
    expect(matchRoute('/o', routes)).toBeNull();
    expect(matchRoute('/', routes)).toBeNull();
    expect(matchRoute('/proxy', routes)).toBeNull();
  });

  it('最长前缀优先', () => {
    const nested = parseRoutes('{"/a":"https://a.example.com","/a/b":"https://b.example.com"}');
    expect(matchRoute('/a/b/c', nested)?.prefix).toBe('/a/b');
    expect(matchRoute('/a/c', nested)?.prefix).toBe('/a');
  });
});

describe('buildUpstreamUrl', () => {
  it('默认剥离前缀', () => {
    const route = matchRoute('/oa/v1/chat', routes)!;
    const url = buildUpstreamUrl(route, new URL('https://proxy.test/oa/v1/chat'), route.strip);
    expect(url.toString()).toBe('https://api.openai.com/v1/chat');
  });

  it('访问前缀本身时上游路径为 /', () => {
    const route = matchRoute('/oa', routes)!;
    const url = buildUpstreamUrl(route, new URL('https://proxy.test/oa'), route.strip);
    expect(url.toString()).toBe('https://api.openai.com/');
  });

  it('strip=false 时保留完整路径', () => {
    const route = matchRoute('/raw/a/b', routes)!;
    const url = buildUpstreamUrl(route, new URL('https://proxy.test/raw/a/b'), route.strip);
    expect(url.toString()).toBe('https://raw.example.com/raw/a/b');
  });

  it('保留上游地址自带的路径前缀', () => {
    const route = matchRoute('/base/models', routes)!;
    const url = buildUpstreamUrl(route, new URL('https://proxy.test/base/models'), route.strip);
    expect(url.toString()).toBe('https://base.example.com/v1/models');
  });

  it('保留普通查询参数，剔除 Worker 控制参数', () => {
    const route = matchRoute('/oa/v1/chat', routes)!;
    const url = buildUpstreamUrl(
      route,
      new URL(
        'https://proxy.test/oa/v1/chat?foo=bar&token=secret&strip=token&mask=user.name&replace=a%E2%86%92b&setHeader=X-A%3A%201&removeHeader=Set-Cookie&foo=baz',
      ),
      route.strip,
    );
    expect(url.pathname).toBe('/v1/chat');
    expect(url.searchParams.getAll('foo')).toEqual(['bar', 'baz']);
    for (const key of ['token', 'strip', 'mask', 'replace', 'setHeader', 'removeHeader', 'url']) {
      expect(url.searchParams.has(key)).toBe(false);
    }
  });

  it('保留路径中的百分号编码，不重复编码', () => {
    const route = matchRoute('/oa/v1', routes)!;
    const url = buildUpstreamUrl(route, new URL('https://proxy.test/oa/v1/a%20b/c%2Fd'), route.strip);
    expect(url.pathname).toBe('/v1/a%20b/c%2Fd');
  });
});
