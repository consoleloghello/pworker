/**
 * 响应改写：解析查询参数里的改写指令，并对响应体/响应头执行。
 *
 * 支持的查询参数（均支持重复出现，也可用逗号分隔多项的地方已在注释里说明）：
 *   strip=path1,path2         删除 JSON 字段（点路径；数组下标用数字，如 items.0.token）
 *   mask=path1,path2          把 JSON 字段的值替换为 "***"
 *   replace=旧→新             字符串替换（可以重复传多组；分隔符支持 "→" 或 "->"）
 *   setHeader=名称: 值        设置/覆盖响应头（可以重复传）
 *   removeHeader=名称,名称    删除响应头
 *
 * 只要出现 strip / mask / replace，就会把上游响应缓冲下来改写；否则保持流式透传。
 */

export interface ReplaceRule {
  from: string;
  to: string;
}

export interface HeaderRule {
  name: string;
  value: string;
}

export interface RewriteOptions {
  strip: string[];
  mask: string[];
  replace: ReplaceRule[];
  setHeader: HeaderRule[];
  removeHeader: string[];
  /** 是否需要读取响应体来改写（strip/mask/replace 任一存在） */
  hasBodyRewrite: boolean;
}

export class ParamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParamError';
  }
}

const MASK_VALUE = '***';

function splitList(values: string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    for (const part of value.split(',')) {
      const t = part.trim();
      if (t) out.push(t);
    }
  }
  return out;
}

export function parseRewriteOptions(params: URLSearchParams): RewriteOptions {
  const strip = splitList(params.getAll('strip'));
  const mask = splitList(params.getAll('mask'));

  const replace: ReplaceRule[] = [];
  for (const raw of params.getAll('replace')) {
    if (!raw) continue;
    let index = raw.indexOf('→');
    let separatorLength = 1;
    if (index === -1) {
      index = raw.indexOf('->');
      separatorLength = 2;
    }
    if (index === -1) {
      throw new ParamError(`replace 参数格式应为 "原字符串→新字符串"，收到：${raw}`);
    }
    const from = raw.slice(0, index);
    const to = raw.slice(index + separatorLength);
    if (from.length === 0) {
      throw new ParamError(`replace 的 "原字符串" 不能为空：${raw}`);
    }
    replace.push({ from, to });
  }

  const setHeader: HeaderRule[] = [];
  for (const raw of params.getAll('setHeader')) {
    if (!raw) continue;
    const index = raw.indexOf(':');
    if (index <= 0) {
      throw new ParamError(`setHeader 参数格式应为 "名称: 值"，收到：${raw}`);
    }
    const name = raw.slice(0, index).trim();
    const value = raw.slice(index + 1).trim();
    if (!name) {
      throw new ParamError(`setHeader 的头名称不能为空：${raw}`);
    }
    setHeader.push({ name, value });
  }

  const removeHeader = splitList(params.getAll('removeHeader')).map((n) => n.toLowerCase());

  return {
    strip,
    mask,
    replace,
    setHeader,
    removeHeader,
    hasBodyRewrite: strip.length > 0 || mask.length > 0 || replace.length > 0,
  };
}

// ---------------------------------------------------------------------------
// JSON 字段操作
// ---------------------------------------------------------------------------

/** 防止原型污染：路径里出现这些键名直接忽略 */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parsePath(path: string): string[] | null {
  const segments = path
    .split('.')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (segments.length === 0) return null;
  if (segments.some((s) => FORBIDDEN_KEYS.has(s))) return null;
  return segments;
}

type LeafOp = (container: Record<string, unknown> | unknown[], key: string | number) => void;

function applyPath(root: unknown, path: string, op: LeafOp): void {
  const segments = parsePath(path);
  if (!segments) return;

  let node: unknown = root;
  for (let i = 0; i < segments.length - 1; i++) {
    if (node === null || typeof node !== 'object') return;
    const segment = segments[i] as string;
    if (Array.isArray(node)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= node.length) return;
      node = node[index];
    } else {
      if (!Object.prototype.hasOwnProperty.call(node, segment)) return;
      node = (node as Record<string, unknown>)[segment];
    }
  }

  if (node === null || typeof node !== 'object') return;
  const last = segments[segments.length - 1] as string;
  if (Array.isArray(node)) {
    const index = Number(last);
    if (!Number.isInteger(index) || index < 0 || index >= node.length) return;
    op(node, index);
  } else {
    if (!Object.prototype.hasOwnProperty.call(node, last)) return;
    op(node as Record<string, unknown>, last);
  }
}

/** 删除对象字段；数组元素用下标定位时置为 null（避免下标位移） */
export function stripField(root: unknown, path: string): void {
  applyPath(root, path, (container, key) => {
    if (Array.isArray(container)) {
      container[key as number] = null;
    } else {
      delete (container as Record<string, unknown>)[key as string];
    }
  });
}

/** 把字段值替换为 "***" */
export function maskField(root: unknown, path: string): void {
  applyPath(root, path, (container, key) => {
    if (Array.isArray(container)) {
      container[key as number] = MASK_VALUE;
    } else {
      (container as Record<string, unknown>)[key as string] = MASK_VALUE;
    }
  });
}

// ---------------------------------------------------------------------------
// 响应体改写
// ---------------------------------------------------------------------------

function mimeOf(contentType: string): string {
  return (contentType.split(';')[0] ?? '').trim().toLowerCase();
}

export function isJsonContentType(contentType: string): boolean {
  const mime = mimeOf(contentType);
  return mime === 'application/json' || mime.endsWith('+json');
}

export function isTextContentType(contentType: string): boolean {
  const mime = mimeOf(contentType);
  if (mime.startsWith('text/')) return true;
  if (mime.endsWith('+json') || mime.endsWith('+xml')) return true;
  return (
    mime === 'application/json' ||
    mime === 'application/javascript' ||
    mime === 'application/xml' ||
    mime === 'application/xhtml+xml' ||
    mime === 'application/x-www-form-urlencoded' ||
    mime === 'image/svg+xml'
  );
}

export interface BodyRewriteResult {
  text: string;
  changed: boolean;
}

/**
 * 对响应文本执行改写：
 * - strip / mask 仅当响应是 JSON（application/json 或 *+json）时生效；解析失败则原样返回
 * - replace 仅当响应是文本类（text/*、JSON、XML 等）时生效；二进制响应跳过
 */
export function rewriteBody(text: string, contentType: string, options: RewriteOptions): BodyRewriteResult {
  let current = text;
  let changed = false;

  if (options.strip.length > 0 || options.mask.length > 0) {
    if (isJsonContentType(contentType)) {
      try {
        const data: unknown = JSON.parse(current);
        for (const path of options.strip) stripField(data, path);
        for (const path of options.mask) maskField(data, path);
        current = JSON.stringify(data);
        changed = true;
      } catch {
        // 响应不是合法 JSON：保持原样，不做任何修改
      }
    }
  }

  if (options.replace.length > 0 && isTextContentType(contentType)) {
    for (const { from, to } of options.replace) {
      if (current.includes(from)) {
        current = current.split(from).join(to);
        changed = true;
      }
    }
  }

  return { text: current, changed };
}
