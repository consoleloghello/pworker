/**
 * 管理员一键开关：GET /admin 看状态页，POST /admin 切换 state=on|off。
 * 需要独立的管理员口令 ADMIN_TOKEN（与普通用户 TOKEN 分开，分享给使用者不会泄露开关权限）。
 */
import { tokenEquals } from './auth';
import type { ProxyConfig } from './config';
import { VERSION } from './constants';
import { jsonOk, ProxyError } from './errors';
import type { Storage } from './storage';
import { isServiceEnabled, setServiceEnabled } from './switch';

export const ADMIN_TOKEN_HEADER = 'x-admin-token';

interface AdminInput {
  token: string | null;
  state: string | null;
}

/** 读取管理员口令（请求头 > 表单 > 查询参数）与 state 参数（表单 > 查询参数） */
async function readAdminInput(request: Request, url: URL): Promise<AdminInput> {
  let form: URLSearchParams | null = null;
  if (request.method === 'POST') {
    const contentType = request.headers.get('content-type') ?? '';
    if (contentType.includes('application/x-www-form-urlencoded')) {
      form = new URLSearchParams(await request.text());
    }
  }
  const headerToken = request.headers.get(ADMIN_TOKEN_HEADER)?.trim();
  const formToken = form?.get('token')?.trim();
  const queryToken = url.searchParams.get('token')?.trim();
  const token = headerToken || formToken || queryToken || null;
  const state = (form?.get('state') ?? url.searchParams.get('state'))?.trim() || null;
  return { token, state };
}

function assertAdminToken(provided: string | null, config: ProxyConfig): void {
  if (!config.adminToken) {
    throw new ProxyError(
      500,
      'admin_token_not_configured',
      '服务端未配置 ADMIN_TOKEN：执行 `bunx wrangler secret put ADMIN_TOKEN`（本地调试写入 .dev.vars）',
    );
  }
  if (!provided || !tokenEquals(provided, config.adminToken)) {
    throw new ProxyError(
      401,
      'unauthorized',
      '需要管理员口令：打开 /admin?token=<ADMIN_TOKEN>，或用 X-Admin-Token 请求头',
    );
  }
}

/** 浏览器（Accept 含 text/html）返回 HTML，其余（curl/脚本）默认返回 JSON */
function prefersHtml(request: Request, url: URL): boolean {
  const format = url.searchParams.get('format');
  if (format === 'html') return true;
  if (format === 'json') return false;
  return (request.headers.get('accept') ?? '').includes('text/html');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderStatusPage(options: { enabled: boolean; token: string; updated: string | null }): string {
  const { enabled, token, updated } = options;
  const tokenAttr = escapeHtml(token);
  const refreshHref = `/admin?token=${encodeURIComponent(token)}`;
  const nextState = enabled ? 'off' : 'on';
  const buttonLabel = enabled ? '关闭服务' : '开启服务';
  const flash = updated
    ? `<p class="flash">已收到切换为「${updated === 'on' ? '开启' : '关闭'}」的请求。状态同步到所有地区最多约 1 分钟。</p>`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>pworker 服务开关</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
  background:linear-gradient(160deg,#eef2ff 0%,#f8fafc 55%,#ecfeff 100%);color:#0f172a}
.card{width:100%;max-width:460px;background:#fff;border-radius:20px;padding:28px 26px;
  box-shadow:0 18px 50px rgba(15,23,42,.12);border:1px solid rgba(15,23,42,.06)}
h1{margin:0 0 18px;font-size:20px;letter-spacing:.2px;text-align:center}
.status{display:flex;align-items:center;justify-content:center;gap:10px;font-size:18px;font-weight:700;
  padding:16px;border-radius:14px;margin-bottom:14px}
.status .dot{width:12px;height:12px;border-radius:50%;display:inline-block}
.status.on{background:#ecfdf5;color:#047857;border:1px solid #a7f3d0}
.status.on .dot{background:#10b981;box-shadow:0 0 0 4px rgba(16,185,129,.18)}
.status.off{background:#fef2f2;color:#b91c1c;border:1px solid #fecaca}
.status.off .dot{background:#ef4444;box-shadow:0 0 0 4px rgba(239,68,68,.16)}
.hint{font-size:13.5px;line-height:1.6;color:#475569;margin:0 0 18px;text-align:center}
form{margin:0}
button{width:100%;border:0;border-radius:14px;padding:15px 16px;font-size:17px;font-weight:700;
  cursor:pointer;transition:transform .06s ease,box-shadow .15s ease;font-family:inherit}
button:active{transform:scale(.985)}
.btn-on{background:#059669;color:#fff;box-shadow:0 8px 22px rgba(5,150,105,.28)}
.btn-on:hover{background:#047857}
.btn-off{background:#dc2626;color:#fff;box-shadow:0 8px 22px rgba(220,38,38,.24)}
.btn-off:hover{background:#b91c1c}
.flash{margin:16px 0 0;font-size:13px;line-height:1.5;color:#0369a1;background:#e0f2fe;
  border:1px solid #bae6fd;border-radius:10px;padding:10px 12px;text-align:center}
.meta{margin:14px 0 0;font-size:12.5px;line-height:1.7;color:#64748b;text-align:center}
.meta a{color:#2563eb;text-decoration:none}
.meta a:hover{text-decoration:underline}
@media (prefers-color-scheme:dark){
  body{background:linear-gradient(160deg,#0f172a 0%,#111827 60%,#0b1120 100%);color:#e2e8f0}
  .card{background:#1e293b;border-color:rgba(148,163,184,.16);box-shadow:0 18px 50px rgba(0,0,0,.45)}
  .status.on{background:#052e22;border-color:#065f46;color:#34d399}
  .status.off{background:#3a1114;border-color:#7f1d1d;color:#f87171}
  .hint{color:#94a3b8}
  .flash{background:#082f49;border-color:#075985;color:#7dd3fc}
  .meta{color:#94a3b8}
  .meta a{color:#60a5fa}
}
</style>
</head>
<body>
<main class="card">
  <h1>pworker 服务开关</h1>
  <div class="status ${enabled ? 'on' : 'off'}">
    <span class="dot"></span>
    <span>当前状态：${enabled ? '已开启（使用中）' : '已关闭'}</span>
  </div>
  <p class="hint">${
    enabled
      ? '现在服务正常可用。关闭后，所有业务接口都会返回 503 service_disabled，只有本页和 /health 仍可访问。'
      : '现在服务处于关闭状态，所有业务接口返回 503 service_disabled。需要用的时候点下面按钮开启即可。'
  }</p>
  <form method="post" action="/admin">
    <input type="hidden" name="token" value="${tokenAttr}">
    <input type="hidden" name="state" value="${nextState}">
    <button type="submit" class="${enabled ? 'btn-off' : 'btn-on'}">${buttonLabel}</button>
  </form>
  ${flash}
  <p class="meta">切换最多约 1 分钟后在所有地区生效（Cloudflare KV 同步延迟）。<br>
    <a href="${escapeHtml(refreshHref)}">刷新状态</a> ·
    <a href="/health" target="_blank" rel="noopener">查看 /health</a> · pworker v${VERSION}</p>
</main>
</body>
</html>`;
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex, nofollow',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
    },
  });
}

/** /admin 处理：GET 看状态，POST 切换；不受服务开关影响（关闭时也能用它重新开启） */
export async function handleAdmin(
  request: Request,
  url: URL,
  config: ProxyConfig,
  storage: Storage,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'POST') {
    throw new ProxyError(405, 'method_not_allowed', '/admin 只支持 GET（看状态）和 POST（切换开关）');
  }

  const input = await readAdminInput(request, url);
  assertAdminToken(input.token, config);
  const token = input.token as string;

  if (request.method === 'POST') {
    if (input.state !== 'on' && input.state !== 'off') {
      throw new ProxyError(
        400,
        'invalid_param',
        '缺少或非法的 state 参数：需要 state=on（开启）或 state=off（关闭）',
      );
    }
    const enabled = input.state === 'on';
    await setServiceEnabled(storage, enabled);

    if (prefersHtml(request, url)) {
      const location = `/admin?token=${encodeURIComponent(token)}&updated=${input.state}`;
      return new Response(null, {
        status: 303,
        headers: { location, 'cache-control': 'no-store' },
      });
    }
    return jsonOk({ enabled, state: input.state });
  }

  const enabled = await isServiceEnabled(storage, config);
  if (prefersHtml(request, url)) {
    const updated = url.searchParams.get('updated');
    return htmlResponse(
      renderStatusPage({
        enabled,
        token,
        updated: updated === 'on' || updated === 'off' ? updated : null,
      }),
    );
  }
  return jsonOk({
    enabled,
    defaultEnabled: config.defaultEnabled,
    switchKey: 'service:enabled',
    version: VERSION,
  });
}
