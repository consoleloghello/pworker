/**
 * Worker 的环境绑定。
 *
 * 配置来自 wrangler.toml 的 [vars]，密钥来自 `wrangler secret put`（本地调试来自 .dev.vars）。
 */
export interface Env {
  /** 访问本服务的 Token（secret，必需）。缺失时除 /health、/echo 外所有请求返回 500 token_not_configured。 */
  TOKEN?: string;
  /** 注入到固定上游路由的密钥（secret，可选），以 `Authorization: Bearer <key>` 发送。 */
  UPSTREAM_KEY?: string;
  /** /proxy?url= 的主机白名单，逗号分隔：精确主机名或 *.通配符子域。空 = 拒绝所有；"*" = 全部放行。 */
  ALLOW_HOSTS?: string;
  /** 固定上游路由表 JSON：{"/前缀": "https://上游"}。 */
  ROUTES?: string;
  /** 上游超时毫秒，默认 30000。 */
  TIMEOUT_MS?: string;
  /** 转发给上游前额外删除的请求头，逗号分隔。 */
  DELETE_HEADERS?: string;
  /** 预留的 KV 绑定（当前路由未使用，见 src/storage/）。 */
  STORAGE?: KVNamespace;
}
