import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  DEFAULT_TIMEOUT_MS,
  getConfig,
  parseAllowHosts,
  parseConfig,
  parseDefaultEnabled,
  parseRoutes,
  parseTimeout,
} from '../src/config';

describe('parseAllowHosts', () => {
  it('解析逗号分隔列表并转小写', () => {
    expect(parseAllowHosts(' API.GitHub.com , *.Example.com ')).toEqual({
      allowHosts: ['api.github.com', '*.example.com'],
      allowAllHosts: false,
    });
  });

  it('空字符串得到空白名单（拒绝一切）', () => {
    expect(parseAllowHosts('')).toEqual({ allowHosts: [], allowAllHosts: false });
    expect(parseAllowHosts('  ,  ')).toEqual({ allowHosts: [], allowAllHosts: false });
  });

  it('"*" 表示放行所有主机', () => {
    expect(parseAllowHosts('*')).toEqual({ allowHosts: [], allowAllHosts: true });
    expect(parseAllowHosts('api.a.com,*')).toEqual({ allowHosts: ['api.a.com'], allowAllHosts: true });
  });

  it('非法项抛 ConfigError（带协议 / 端口 / 路径 / 单词主机名）', () => {
    expect(() => parseAllowHosts('https://api.a.com')).toThrow(ConfigError);
    expect(() => parseAllowHosts('api.a.com:443')).toThrow(ConfigError);
    expect(() => parseAllowHosts('api.a.com/path')).toThrow(ConfigError);
    expect(() => parseAllowHosts('localhost')).toThrow(ConfigError);
    expect(() => parseAllowHosts('*.')).toThrow(ConfigError);
  });

  it('接受 IP 地址', () => {
    expect(parseAllowHosts('1.2.3.4').allowHosts).toEqual(['1.2.3.4']);
  });
});

describe('parseRoutes', () => {
  it('字符串写法：默认 strip=true、inject=true，按前缀长度降序排列', () => {
    const routes = parseRoutes('{"/a":"https://a.example.com","/long/path":"https://b.example.com"}');
    expect(routes.map((r) => r.prefix)).toEqual(['/long/path', '/a']);
    expect(routes[0]).toMatchObject({ strip: true, inject: true });
    expect(routes[0]?.target.toString()).toBe('https://b.example.com/');
  });

  it('对象写法可关闭 strip / inject', () => {
    const routes = parseRoutes(
      '{"/x":{"target":"https://x.example.com/base/","strip":false,"inject":false}}',
    );
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({ prefix: '/x', strip: false, inject: false });
    expect(routes[0]?.target.toString()).toBe('https://x.example.com/base');
  });

  it('前缀自动补 / 并去掉尾部斜杠', () => {
    const routes = parseRoutes('{"oa/":"https://api.openai.com"}');
    expect(routes[0]?.prefix).toBe('/oa');
  });

  it('空输入返回空数组', () => {
    expect(parseRoutes('')).toEqual([]);
  });

  it('非法配置抛 ConfigError', () => {
    expect(() => parseRoutes('{bad json')).toThrow(/不是合法 JSON/);
    expect(() => parseRoutes('[]')).toThrow(/JSON 对象/);
    expect(() => parseRoutes('{"/a":123}')).toThrow(/ROUTES\["\/a"\]/);
    expect(() => parseRoutes('{"/a":"not-a-url"}')).toThrow(/不是合法 URL/);
    expect(() => parseRoutes('{"/a":"http://a.example.com"}')).toThrow(/必须是 https/);
    expect(() => parseRoutes('{"/a":"https://a.example.com?x=1"}')).toThrow(/查询串/);
    expect(() => parseRoutes('{"/": "https://a.example.com"}')).toThrow(/不能是 "\/"/);
    expect(() => parseRoutes('{"/oa":"https://a.example.com","oa/":"https://b.example.com"}')).toThrow(/重复前缀/);
    expect(() => parseRoutes('{"/proxy":"https://a.example.com"}')).toThrow(/冲突/);
    expect(() => parseRoutes('{"/echo ":"https://a.example.com"}')).toThrow(ConfigError);
  });
});

describe('parseTimeout', () => {
  it('默认 30000，并做上下限裁剪', () => {
    expect(parseTimeout(undefined)).toBe(DEFAULT_TIMEOUT_MS);
    expect(parseTimeout('')).toBe(DEFAULT_TIMEOUT_MS);
    expect(parseTimeout('5000')).toBe(5000);
    expect(parseTimeout('10')).toBe(1000);
    expect(parseTimeout('99999999')).toBe(300_000);
  });

  it('非法值抛 ConfigError', () => {
    expect(() => parseTimeout('abc')).toThrow(ConfigError);
    expect(() => parseTimeout('-1')).toThrow(ConfigError);
    expect(() => parseTimeout('0')).toThrow(ConfigError);
  });
});

describe('parseDefaultEnabled', () => {
  it('缺省/空串与真值写法都解析为 true', () => {
    for (const v of [undefined, '', '  ', 'true', 'TRUE', '1', 'on', 'yes']) {
      expect(parseDefaultEnabled(v as string | undefined)).toBe(true);
    }
  });

  it('假值写法解析为 false', () => {
    for (const v of ['false', 'FALSE', '0', 'off', 'no', ' Off ']) {
      expect(parseDefaultEnabled(v)).toBe(false);
    }
  });

  it('非法值抛 ConfigError', () => {
    expect(() => parseDefaultEnabled('maybe')).toThrow(ConfigError);
  });
});

describe('parseConfig / getConfig', () => {
  it('解析完整的 env 并归一化 secret', () => {
    const config = parseConfig({
      TOKEN: '  tok  ',
      UPSTREAM_KEY: '',
      ADMIN_TOKEN: '  admin-tok  ',
      ALLOW_HOSTS: 'api.github.com',
      ROUTES: '{"/oa":"https://api.openai.com"}',
      TIMEOUT_MS: '5000',
      DELETE_HEADERS: 'Cookie, Referer',
      DEFAULT_ENABLED: 'false',
    });
    expect(config.token).toBe('tok');
    expect(config.upstreamKey).toBeNull();
    expect(config.adminToken).toBe('admin-tok');
    expect(config.allowHosts).toEqual(['api.github.com']);
    expect(config.routes).toHaveLength(1);
    expect(config.timeoutMs).toBe(5000);
    expect(config.deleteHeaders).toEqual(['cookie', 'referer']);
    expect(config.defaultEnabled).toBe(false);
  });

  it('ADMIN_TOKEN 缺失或空白时为 null，DEFAULT_ENABLED 缺失时为 true', () => {
    const config = parseConfig({ TOKEN: 't' });
    expect(config.adminToken).toBeNull();
    expect(config.defaultEnabled).toBe(true);
  });

  it('同一个 env 对象返回缓存的配置，且不缓存错误', () => {
    const env = { TOKEN: 't', ROUTES: '{"/oa":"https://api.openai.com"}' };
    expect(getConfig(env)).toBe(getConfig(env));

    const badEnv = { TOKEN: 't', ROUTES: '{bad' };
    expect(() => getConfig(badEnv)).toThrow(ConfigError);
    expect(() => getConfig(badEnv)).toThrow(ConfigError);
  });
});
