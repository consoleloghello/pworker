import { describe, expect, it } from 'vitest';
import {
  isJsonContentType,
  isTextContentType,
  maskField,
  ParamError,
  parseRewriteOptions,
  rewriteBody,
  stripField,
} from '../src/rewrite';

const params = (query: string) => new URLSearchParams(query);

describe('parseRewriteOptions', () => {
  it('无参数时 hasBodyRewrite 为 false', () => {
    const opts = parseRewriteOptions(params('url=https%3A%2F%2Fa.com'));
    expect(opts).toEqual({
      strip: [],
      mask: [],
      replace: [],
      setHeader: [],
      removeHeader: [],
      hasBodyRewrite: false,
    });
  });

  it('解析 strip / mask（支持逗号分隔与重复参数）', () => {
    const opts = parseRewriteOptions(params('strip=a,b&strip=c&mask=user.token'));
    expect(opts.strip).toEqual(['a', 'b', 'c']);
    expect(opts.mask).toEqual(['user.token']);
    expect(opts.hasBodyRewrite).toBe(true);
  });

  it('replace 支持 "→" 与 "->" 分隔符，且可重复多组', () => {
    const opts = parseRewriteOptions(
      params(`replace=${encodeURIComponent('foo→bar')}&replace=${encodeURIComponent('a->b->c')}`),
    );
    expect(opts.replace).toEqual([
      { from: 'foo', to: 'bar' },
      { from: 'a', to: 'b->c' },
    ]);
  });

  it('replace 允许把内容替换为空', () => {
    const opts = parseRewriteOptions(params(`replace=${encodeURIComponent('foo→')}`));
    expect(opts.replace).toEqual([{ from: 'foo', to: '' }]);
  });

  it('replace / setHeader 格式错误抛 ParamError', () => {
    expect(() => parseRewriteOptions(params('replace=noarrow'))).toThrow(ParamError);
    expect(() => parseRewriteOptions(params(`replace=${encodeURIComponent('→x')}`))).toThrow(ParamError);
    expect(() => parseRewriteOptions(params('setHeader=NoColon'))).toThrow(ParamError);
    expect(() => parseRewriteOptions(params(`setHeader=${encodeURIComponent(': v')}`))).toThrow(ParamError);
  });

  it('解析 setHeader 与 removeHeader', () => {
    const opts = parseRewriteOptions(
      params(`setHeader=${encodeURIComponent('X-New: hello')}&setHeader=${encodeURIComponent('X-Other: 2')}&removeHeader=Set-Cookie,X-Foo`),
    );
    expect(opts.setHeader).toEqual([
      { name: 'X-New', value: 'hello' },
      { name: 'X-Other', value: '2' },
    ]);
    expect(opts.removeHeader).toEqual(['set-cookie', 'x-foo']);
    expect(opts.hasBodyRewrite).toBe(false);
  });

  it('只有头改写时不算 body 改写', () => {
    const opts = parseRewriteOptions(params('removeHeader=Set-Cookie'));
    expect(opts.hasBodyRewrite).toBe(false);
  });
});

describe('content-type 判定', () => {
  it('JSON 类型', () => {
    expect(isJsonContentType('application/json')).toBe(true);
    expect(isJsonContentType('application/json; charset=utf-8')).toBe(true);
    expect(isJsonContentType('application/problem+json')).toBe(true);
    expect(isJsonContentType('text/html')).toBe(false);
  });

  it('文本类型', () => {
    expect(isTextContentType('text/plain; charset=utf-8')).toBe(true);
    expect(isTextContentType('text/html')).toBe(true);
    expect(isTextContentType('application/json')).toBe(true);
    expect(isTextContentType('image/png')).toBe(false);
    expect(isTextContentType('application/octet-stream')).toBe(false);
  });
});

describe('JSON 字段操作', () => {
  it('删除嵌套字段，路径不存在时静默忽略', () => {
    const data = { user: { name: 'bob', token: 'abc' }, keep: 1 };
    stripField(data, 'user.token');
    stripField(data, 'user.missing.deep');
    stripField(data, 'nothing.here');
    expect(data).toEqual({ user: { name: 'bob' }, keep: 1 });
  });

  it('数组下标定位：strip 置为 null', () => {
    const data = { ids: [1, 2, 3] };
    stripField(data, 'ids.1');
    expect(data.ids).toEqual([1, null, 3]);
  });

  it('mask 把叶子值替换为 "***"，也可屏蔽整个子树', () => {
    const data: Record<string, unknown> = { user: { name: 'bob', token: 'abc' }, pass: 'x' };
    maskField(data, 'user.name');
    maskField(data, 'pass');
    expect(data).toEqual({ user: { name: '***', token: 'abc' }, pass: '***' });
    maskField(data, 'user');
    expect(data.user).toBe('***');
  });

  it('原型污染路径被忽略', () => {
    const data: Record<string, unknown> = {};
    stripField(data, '__proto__.polluted');
    maskField(data, 'constructor.prototype.polluted');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(data).toEqual({});
  });
});

describe('rewriteBody', () => {
  const jsonOpts = parseRewriteOptions(
    params(
      `strip=user.token&mask=user.name&replace=${encodeURIComponent('foo→bar')}`,
    ),
  );

  it('JSON 响应同时应用 strip / mask / replace', () => {
    const input = JSON.stringify({
      user: { name: 'bob', token: 'abc' },
      note: 'hi foo and foo',
    });
    const { text, changed } = rewriteBody(input, 'application/json; charset=utf-8', jsonOpts);
    expect(changed).toBe(true);
    expect(JSON.parse(text)).toEqual({ user: { name: '***' }, note: 'hi bar and bar' });
  });

  it('+json 类型同样生效', () => {
    const { text } = rewriteBody(JSON.stringify({ user: { token: 'x' } }), 'application/problem+json', jsonOpts);
    expect(JSON.parse(text)).toEqual({ user: {} });
  });

  it('非 JSON 响应跳过 strip/mask，但仍执行 replace', () => {
    const opts = parseRewriteOptions(params(`strip=a&replace=${encodeURIComponent('foo→bar')}`));
    const { text } = rewriteBody('<p>foo</p>', 'text/html', opts);
    expect(text).toBe('<p>bar</p>');
  });

  it('非法 JSON 响应保持原样', () => {
    const { text, changed } = rewriteBody('not json foo', 'application/json', jsonOpts);
    expect(changed).toBe(true); // 只发生了 replace
    expect(text).toBe('not json bar');
  });

  it('二进制响应跳过所有改写', () => {
    const opts = parseRewriteOptions(params(`strip=a&replace=${encodeURIComponent('a→b')}`));
    const { text, changed } = rewriteBody('aaaa', 'image/png', opts);
    expect(text).toBe('aaaa');
    expect(changed).toBe(false);
  });

  it('数组元素 mask / strip', () => {
    const opts = parseRewriteOptions(params('strip=list.0.secret&mask=list.1.pass'));
    const input = JSON.stringify({ list: [{ secret: 1, a: 1 }, { pass: 2, b: 2 }] });
    const { text } = rewriteBody(input, 'application/json', opts);
    expect(JSON.parse(text)).toEqual({ list: [{ a: 1 }, { pass: '***', b: 2 }] });
  });
});
