/** 服务版本号（会出现在 /health 与日志里） */
export const VERSION = '1.0.0';

/** Worker 自身使用的控制参数：只在 Worker 内消费，绝不转发给上游 */
export const CONTROL_PARAMS = new Set([
  'url',
  'token',
  'strip',
  'mask',
  'replace',
  'setHeader',
  'removeHeader',
]);

/** 逐跳（hop-by-hop）头：只对单条连接有意义，请求和响应都不能转发 */
export const HOP_BY_HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];
