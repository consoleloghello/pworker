# pworker

> 👉 **不懂代码 / 只想会用？** 看 **[使用说明.md](./使用说明.md)**（图文步骤、报错对照表、管理员网页操作手册）。

个人自用的 Cloudflare Worker HTTP 代理 / 中转服务。

收到请求 → 校验 Token → 转发上游 → 把上游响应（默认流式）返回给客户端，可选地对响应体 / 响应头做改写。

## 特性

- **两种转发模式**
  - `/proxy?url=<编码后的目标地址>`：任意主机转发，但只允许 **https**，且主机必须在 `ALLOW_HOSTS` 白名单内（支持 `*.子域` 通配符）
  - **固定上游路由**：在 `ROUTES` 里配置前缀 → 上游，如 `/oa/v1/chat` → `https://api.openai.com/v1/chat`（前缀自动剥离）
- **鉴权**：`X-Token` 请求头 或 `?token=` 查询参数；`/health`、`/echo`、OPTIONS 预检公开，其余全部需要 token
- **密钥注入**：`UPSTREAM_KEY` 只注入到固定上游路由（`Authorization: Bearer <key>`），`/proxy` 不注入，避免把 key 送给白名单里的其他域名
- **流式透传**：不传改写参数时直接把上游的 `ReadableStream` 透传给客户端，SSE / 大文件下载都不缓冲
- **响应改写（可选）**：`strip` / `mask` / `replace` 改响应体，`setHeader` / `removeHeader` 改响应头；只有传了参数才缓冲
- **CORS**：所有 Worker 响应自动加 CORS 头，`OPTIONS` 预检返回 204；上游自带的 `Access-Control-Allow-Origin` 会被保留
- **超时与重试**：默认 30s 超时（可配）；仅 GET 在「超时 / 网络错误」时重试最多 2 次（退避 200ms → 500ms）；不重试 5xx、不重试非 GET
- **不跟随重定向**：以 `redirect: "manual"` 请求上游，3xx 原样返回客户端（避免被 302 绕过白名单）
- **统一 JSON 错误体** + **结构化请求日志**（`wrangler tail` 可看）
- **存储层已预留**：`Storage` 接口 + 内存实现 + KV 实现，KV 绑定目前注释掉（启用方法见下文），当前路由尚未使用
- **CI/CD**：推送到 `main` 分支自动跑 typecheck + 单测 + `wrangler deploy`（GitHub Actions），pull_request 只跑检查不部署
- 95 个 vitest 单测 + curl 冒烟脚本

## 目录结构

```
.
├── 使用说明.md              # 给非技术使用者的详细使用文档（含管理员网页操作手册）
├── .github/workflows/deploy.yml  # GitHub Actions：push main → 检查+测试+部署 Cloudflare
├── wrangler.toml            # Worker 配置：域名、vars、KV 绑定
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── .dev.vars.example        # 本地调试 secret 示例（复制为 .dev.vars）
├── scripts/
│   ├── smoke.sh             # 本地冒烟测试（起 wrangler dev + curl 断言）
│   └── deploy.sh            # 一键部署（检查登录/占位符 → deploy → 设置 secret）
├── src/
│   ├── index.ts             # 入口：路由分发、统一错误、访问日志
│   ├── handlers.ts          # /health、/echo、/proxy、固定路由的处理函数
│   ├── proxy.ts             # 转发核心：请求头构造、超时/重试、响应包装
│   ├── rewrite.ts           # 响应改写：查询参数解析 + JSON/文本改写
│   ├── routes.ts            # 固定路由匹配与上游 URL 拼接
│   ├── whitelist.ts         # 主机白名单匹配
│   ├── auth.ts              # token 提取与常量时间比较
│   ├── config.ts            # env → 配置解析校验（含缓存）
│   ├── constants.ts         # 版本号、控制参数、逐跳头
│   ├── errors.ts            # 统一错误体与 CORS
│   ├── env.ts               # Env 类型
│   └── storage/
│       ├── index.ts         # Storage 接口、MemoryStorage、createStorage
│       └── kv.ts            # KvStorage（KV 实现）
└── test/                    # vitest 单测（含 worker 级集成测试，mock fetch）
```

## 快速开始（本地）

```bash
bun install
cp .dev.vars.example .dev.vars   # 自己填 TOKEN（如 openssl rand -hex 24）与可选的 UPSTREAM_KEY
TOKEN=$(grep '^TOKEN=' .dev.vars | cut -d= -f2-)
bun run dev                      # http://127.0.0.1:8787
```

```bash
# 公开端点
curl http://127.0.0.1:8787/health
curl -X POST http://127.0.0.1:8787/echo -d 'hello'

# 代理（注意 url 参数要整段 URL 编码）
curl -H "X-Token: ${TOKEN}" \
  'http://127.0.0.1:8787/proxy?url=https%3A%2F%2Fapi.github.com%2Fzen'

# 固定路由：/oa/v1/models → https://api.openai.com/v1/models（自动带 Authorization: Bearer $UPSTREAM_KEY）
curl -H "X-Token: ${TOKEN}" http://127.0.0.1:8787/oa/v1/models
```

测试：

```bash
bun run typecheck   # tsc --noEmit
bun run test        # 95 个 vitest 单测
bun run smoke       # 起 wrangler dev 后 curl 逐项断言（不依赖外网）
```

> 本地 `wrangler dev` 时 `routes` 不会生效，可以直接跑。

## 配置说明

### `wrangler.toml`

| 配置 | 位置 | 说明 |
| --- | --- | --- |
| `name` | 顶层 | Worker 名，当前为 `pworker` |
| `routes` | 顶层 | 自定义域名，当前为 `yisike.cc.cd`（域名需托管在同一 Cloudflare 账号下，wrangler 会自动创建 DNS 记录与证书） |
| `ALLOW_HOSTS` | `[vars]` | `/proxy` 主机白名单，逗号分隔：`api.github.com,*.example.com`。留空 = 拒绝一切 `/proxy`；`*` = 放行所有 https 主机。`*.example.com` 只匹配子域，不含 `example.com` 根域本身 |
| `ROUTES` | `[vars]` | 固定上游路由表 JSON：`{"/oa":"https://api.openai.com"}`，也支持 `{"/oa":{"target":"https://...","strip":true,"inject":true}}`。上游必须是 https，不能带 `?` 或 `#`；前缀不能是 `/`，不能与 `/proxy`、`/health`、`/echo` 冲突 |
| `TIMEOUT_MS` | `[vars]` | 上游超时毫秒，默认 30000，可配范围 1000 ~ 300000 |
| `DELETE_HEADERS` | `[vars]` | 转发前额外删除的请求头，逗号分隔（如 `Cookie,Referer`）。`X-Token` 与 `token` 查询参数总是自动删除 |
| `[[kv_namespaces]]` | 顶层 | 绑定名 `STORAGE`，目前整段注释掉（当前路由没用到，注释掉是为了 CI 首次部署不因占位 id 失败）。启用方法见「启用 KV 存储」 |

### Secrets（`wrangler secret put`，本地写在 `.dev.vars`）

| 名称 | 必需 | 说明 |
| --- | --- | --- |
| `TOKEN` | 是 | 访问本服务的 token。未设置时受保护路径返回 `500 token_not_configured`（不会裸奔） |
| `UPSTREAM_KEY` | 否 | 只注入到固定上游路由的密钥，以 `Authorization: Bearer <key>` 发送。未设置时固定路由不注入，只透传客户端自带的 `Authorization` |

## 接口文档

### 公开端点（不需要 token）

| 接口 | 说明 |
| --- | --- |
| `GET /health` | `{ ok: true, name: "pworker", version: "1.0.0", ts: "..." }` |
| 任意方法 `/echo` | 回显 `{ ok: true, method, path, query, headers, body }`。注意它会原样回显包括 `token` 在内的所有内容，仅用于调试 |
| `OPTIONS *` | CORS 预检，返回 `204`（`access-control-request-headers` 有值时原样回显为允许头，否则 `*`） |

### `/proxy`（需要 token）

```
/proxy?url=<URL 编码后的完整目标地址>[&改写参数...]
```

- 目标必须是 `https://`，不能带用户名/密码
- 目标主机必须在 `ALLOW_HOSTS` 白名单内，否则 `403 host_not_allowed`
- 目标地址自带的查询串原样保留
- 方法、请求体、请求头（除逐跳头、`X-Token`、`DELETE_HEADERS`）透传给上游
- **不注入** `UPSTREAM_KEY`；客户端自带的 `Authorization` 等头会原样转发

示例（`url` 必须整段编码，否则里面的 `&` 会被当成代理自己的参数）：

```bash
TARGET=$(printf '%s' 'https://api.github.com/search/repositories?q=worker&per_page=1' | jq -sRr @uri)
curl -H 'X-Token: <TOKEN>' "https://yisike.cc.cd/proxy?url=${TARGET}"
```

### 固定上游路由（需要 token）

`ROUTES` 里的每个前缀都会生效，例如 `/oa` → `https://api.openai.com`：

```bash
# 实际请求 https://api.openai.com/v1/chat/completions
curl https://yisike.cc.cd/oa/v1/chat/completions \
  -H 'X-Token: <TOKEN>' \
  -H 'content-type: application/json' \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

- 前缀被剥离：`/oa/v1/chat` → 上游 `/v1/chat`；若上游地址自带路径（如 `https://base.example.com/v1`）会保留为前缀
- 默认注入 `Authorization: Bearer $UPSTREAM_KEY`（覆盖客户端自带的 `Authorization`）；可在路由对象里写 `"inject": false` 关闭
- 客户端请求里的 `token`、`strip`、`mask`、`replace`、`setHeader`、`removeHeader` 等控制参数会被剔除，不发给上游
- SSE 流式响应直接透传，不缓冲

### 响应改写参数（`/proxy` 与固定路由都支持）

只对**响应**生效；所有参数都不会转发给上游。只要出现 `strip`/`mask`/`replace` 其中之一就会缓冲上游响应体（此时转发给上游的请求会去掉 `accept-encoding`，让上游返回未压缩内容），并删掉响应的 `content-encoding` / `content-length` 重新计算。只传 `setHeader`/`removeHeader` 时仍然流式透传。

| 参数 | 格式 | 作用 |
| --- | --- | --- |
| `strip` | `strip=a,b` 或 `strip=a&strip=b` | 删除 JSON 字段。点路径：`user.token`、`items.0.secret`。字段不存在静默忽略；数组元素本身被 strip 时置为 `null` |
| `mask` | `mask=a,b` | 把 JSON 字段值替换为 `"***"`；对父路径 mask 会替换整个子树 |
| `replace` | `replace=旧→新`（也支持 `->`） | 字符串替换，可重复传多组（`&replace=a→b&replace=c→d`）。`旧` 不能为空，`新` 可为空（即删除）。仅对文本类响应生效（`text/*`、JSON、XML 等），二进制跳过 |
| `setHeader` | `setHeader=X-New: hello` | 设置/覆盖响应头，可重复传多组 |
| `removeHeader` | `removeHeader=Set-Cookie` | 删除响应头，可重复或逗号分隔 |

- `strip`/`mask` 只在响应为 JSON（`application/json` 或 `*+json`）时生效；响应不是合法 JSON 则跳过这两项
- 查询串里的 `+` 会被解码成空格、`→` 需编码；建议用 `URLSearchParams` / `encodeURIComponent` 拼参数

示例：

```bash
# 去掉 token 和 password 字段、把 name 打码、把响应里的 foo 替换成 bar、加一个响应头、去掉 Set-Cookie
curl -G -H 'X-Token: <TOKEN>' 'https://yisike.cc.cd/proxy' \
  --data-urlencode 'url=https://api.example.com/user' \
  --data-urlencode 'strip=token,user.password' \
  --data-urlencode 'mask=user.name' \
  --data-urlencode 'replace=foo→bar' \
  --data-urlencode 'setHeader=X-Debug: 1' \
  --data-urlencode 'removeHeader=Set-Cookie'
```

### 错误码（Worker 自己产生的，均为 `{ ok: false, error, detail? }`）

| 状态 | `error` | 场景 |
| --- | --- | --- |
| 400 | `missing_url` | `/proxy` 没有传 `url` |
| 400 | `invalid_url` | `url` 解析失败、不是 https、带了用户名密码 |
| 400 | `invalid_param` | 改写参数格式错误（如 `replace` 没有 `→`、`setHeader` 没有 `:`） |
| 401 | `unauthorized` | token 缺失或错误 |
| 403 | `host_not_allowed` | `/proxy` 目标主机不在 `ALLOW_HOSTS` 内 |
| 404 | `not_found` | 已鉴权但路径未知 |
| 500 | `invalid_config` | `wrangler.toml` 里的配置有误（`detail` 里有具体原因） |
| 500 | `token_not_configured` | 服务端没有设置 `TOKEN` secret |
| 500 | `internal_error` | 未捕获异常 |
| 502 | `upstream_error` | 请求上游失败（网络错误 / DNS 等），GET 已重试过 |
| 504 | `timeout` | 上游在 `TIMEOUT_MS` 内没返回响应头，GET 已重试过 |
| 499 | `client_aborted` | 客户端中途断开（客户端实际收不到这个响应） |

上游自己的错误响应（4xx/5xx）会**原样透传**，不会被包装。

## 行为细节

- **请求头**：默认透传客户端全部请求头，仅剔除逐跳头（`connection`、`keep-alive`、`proxy-authenticate`、`proxy-authorization`、`te`、`trailer`、`transfer-encoding`、`upgrade`、`Connection` 头里点名的额外头）、`host`、`content-length`、`x-token` 以及 `DELETE_HEADERS`
- **响应头**：保留上游响应头，剔除逐跳头与 `content-length`；上游已带 `access-control-allow-origin` 时保留不动，否则补 `*` 与 `access-control-expose-headers: *`
- **日志**：每个请求输出一行 JSON 到 `console.log`，字段：`ts`、`method`、`path`（不含查询串，避免泄露 `?token=`）、`status`、`ms`、`kind`（`health`/`echo`/`preflight`/`proxy`/`route:/oa`/`worker-error`/`config-error`/`internal-error`）、`upstreamHost`、`upstreamStatus`、`retries`、`error`。用 `bunx wrangler tail` 查看
- **超时范围**：只覆盖「建立连接 → 收到上游响应头」这一阶段；响应开始流式回传后不再计时（上游流中途卡住不会触发超时）
- **重试**：只对 `GET` 生效（`POST`/`PUT`/`PATCH`/`DELETE` 从不重试，避免重复副作用）；仅重试超时与网络异常，重试 2 次（第 1 次失败等 200ms，第 2 次失败等 500ms）；上游返回 5xx 不重试
- **`HEAD` 请求**：正常转发，跳过 body 改写（没有 body 可改）
- **`204`/`205`/`304`**：按无 body 状态码处理
- **`ROUTES` 支持对象写法**：`{"/oa": {"target": "https://api.openai.com", "strip": true, "inject": true}}`，`strip`/`inject` 默认都是 `true`

## 部署步骤

### 0. 前置条件

- 域名 `cc.cd`（或 `yisike.cc.cd`）已接入你的 Cloudflare 账号（`routes` 里的 `custom_domain = true` 会由 wrangler 自动创建 DNS 记录与证书）
- 仓库已推到 <https://github.com/consoleloghello/pworker>（默认分支 `main`）

### 1. 配置 GitHub 仓库 Secrets

打开仓库 **Settings → Secrets and variables → Actions → New repository secret**，添加：

| Secret | 必需 | 说明 |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | 是 | Cloudflare Dashboard → My Profile → API Tokens → Create Token → 用 **Edit Cloudflare Workers** 模板（或自定义：Account → Workers Scripts: Edit，Zone → Workers Routes: Edit，Zone → DNS: Edit，Zone 选 `cc.cd`） |
| `CLOUDFLARE_ACCOUNT_ID` | 是 | Cloudflare Dashboard → Workers & Pages 页面右侧的 Account ID（或本地 `bunx wrangler whoami` 查看） |
| `TOKEN` | 建议 | 访问本服务的 token（随便一段足够长的随机串，如 `openssl rand -hex 24`）。设了它 CI 每次部署会自动同步到 Worker |
| `UPSTREAM_KEY` | 可选 | 固定上游路由注入的密钥（如 OpenAI key）。设了它 CI 每次部署会自动同步到 Worker |

> 只设 `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` 也能部署成功，但 Worker 上没有 `TOKEN` 时受保护路由会返回 `500 token_not_configured`，需要另外用 `bunx wrangler secret put TOKEN` 设置。

### 2. 推送代码 → 自动部署

```bash
git push origin main
```

`.github/workflows/deploy.yml` 会自动执行：

1. `bun install --frozen-lockfile`
2. `bun run typecheck` + `bun run test`（95 个单测）
3. `bunx wrangler deploy`（部署 Worker，绑定 `yisike.cc.cd`）
4. 如果 GitHub Secrets 里有 `TOKEN` / `UPSTREAM_KEY`，同步到 Worker

也可以在 GitHub 仓库 **Actions → Deploy to Cloudflare Workers → Run workflow** 手动触发；PR 只跑检查不部署。

### 3. 验证

```bash
curl https://yisike.cc.cd/health
curl -H 'X-Token: <TOKEN>' \
  'https://yisike.cc.cd/proxy?url=https%3A%2F%2Fapi.github.com%2Fzen'
```

### 手动部署（不想用 GitHub Actions 时）

```bash
bunx wrangler login
bun run deploy           # = bash scripts/deploy.sh，会检查占位符、部署、引导设置 TOKEN / UPSTREAM_KEY
# 或完全手动：
bunx wrangler deploy
bunx wrangler secret put TOKEN
bunx wrangler secret put UPSTREAM_KEY    # 可选
```

### 启用 KV 存储（可选，当前路由没用到）

```bash
bunx wrangler kv namespace create STORAGE
# 输出里的 id 填到 wrangler.toml 里被注释掉的 [[kv_namespaces]] 段，然后取消注释：
#   [[kv_namespaces]]
#   binding = "STORAGE"
#   id = "<真实 id>"
```

不启用也完全不影响运行：`createStorage(env)` 在 `env.STORAGE` 不存在时会自动退回 `MemoryStorage`。

## 存储层（当前未接入任何路由）

`src/storage/` 里已经留好抽象，方便以后加持久化功能：

```ts
import { createStorage } from './storage';

const storage = createStorage(env);   // 有 KV 绑定用 KvStorage，没有退回 MemoryStorage
await storage.put('key', 'value', { expirationTtl: 3600 });
const value = await storage.get('key');
```

- 接口：`get(key)` / `put(key, value, { expirationTtl? })` / `delete(key)`
- 换 D1 / Durable Objects 只需要再实现一个 `Storage`
- 由于目前没有任何路由调用它，`[[kv_namespaces]]` 在 `wrangler.toml` 里默认是注释掉的，不影响 Workers 运行（`createStorage` 会自动退回内存实现）

## 常见问题

**Q：`url` 参数里的查询串丢了？**
`url` 必须整段 URL 编码。未编码时 `&per_page=1` 会被解析成 `/proxy` 自己的参数。用 `--data-urlencode 'url=...'` 或 `encodeURIComponent()`。

**Q：为什么 `/proxy` 不注入 `UPSTREAM_KEY`？**
`/proxy` 可以访问白名单里的任意主机，如果注入就是把你唯一的 key 送给所有白名单域名。只有你在 `ROUTES` 里显式配置的固定上游才会注入。如果确实需要给 `/proxy` 也注入，在 `handlers.ts` 的 `handleProxy` 里把 `injectUpstreamKey: false` 改成 `true`。

**Q：上游返回 3xx 为什么不自动跟随？**
跟随重定向会让白名单形同虚设（白名单主机 302 到内网/任意域名）。3xx 和 `Location` 已原样返回，由客户端自己决定是否跟随。

**Q：为什么带上 `strip`/`mask`/`replace` 后不是流式了？**
改写响应体必须先把 body 读完。只要不传这三个参数就是流式透传。只改响应头（`setHeader`/`removeHeader`）也仍然是流式。

**Q：`*.example.com` 为什么不匹配 `example.com`？**
通配符证书语义：`*.example.com` 只匹配子域。需要根域时两个都写：`example.com,*.example.com`。

**Q：`/echo` 是公开的会不会泄露信息？**
它只回显调用者自己发过去的请求。生产环境如果不想暴露，把 `src/index.ts` 里 `/echo` 分支移到 `assertAuthorized` 之后即可。

**Q：部署时提示找不到 `yisike.cc.cd` 或 zone 不对？**
`custom_domain = true` 要求 `cc.cd` 这个域名（zone）已经接入你同一个 Cloudflare 账号。没有的话先在 Cloudflare 控制台 Add a site，或把 `wrangler.toml` 里的 `routes` 整段注释掉先用 `https://pworker.<你的子域>.workers.dev`。

**Q：worker 名字想改？**
改 `wrangler.toml` 里的 `name`，重新 deploy 即可（会创建新的 Worker）。
