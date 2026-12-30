#!/usr/bin/env bash
# 一键部署：登录检查 → 占位配置检查 → 部署 → 确保 secret 已设置 → 输出访问地址
#
# 用法：
#   bun run deploy           # 正常部署
#   FORCE=1 bun run deploy   # 忽略占位符检查强行部署
set -euo pipefail

cd "$(dirname "$0")/.."

FORCE="${FORCE:-0}"
WRANGLER=(bunx wrangler)

step() { printf '\n\033[1m%s\033[0m\n' "$*"; }

step "1/5 检查 Cloudflare 登录状态"
if ! "${WRANGLER[@]}" whoami > /dev/null 2>&1; then
  echo "✗ 未登录。请先执行： bunx wrangler login"
  exit 1
fi
"${WRANGLER[@]}" whoami | head -5

step "2/5 检查 wrangler.toml 配置"
need_fix=0
if grep -qE 'pattern *= *"[^"]*example\.com"' wrangler.toml; then
  echo "✗ 自定义域名还是占位符（example.com），请改成你的真实域名（当前应为 yisike.cc.cd）"
  need_fix=1
fi
if grep -qE '^[[:space:]]*id[[:space:]]*=[[:space:]]*"TODO_KV_NAMESPACE_ID"' wrangler.toml; then
  echo "✗ KV 命名空间 id 还是占位符。请先执行："
  echo "    bunx wrangler kv namespace create STORAGE"
  echo "  再把输出里的 id 填到 wrangler.toml 的 [[kv_namespaces]] → id"
  need_fix=1
fi

if [ "${need_fix}" = "1" ]; then
  if [ "${FORCE}" = "1" ]; then
    echo "⚠ FORCE=1：忽略以上问题继续部署"
  else
    echo ""
    echo "修好后重新运行： bun run deploy    （或 FORCE=1 bun run deploy 强行继续）"
    exit 1
  fi
fi

step "3/5 部署 Worker"
"${WRANGLER[@]}" deploy

step "4/5 确保 secret 已设置"
secrets="$("${WRANGLER[@]}" secret list 2>/dev/null || echo '[]')"

if printf '%s' "${secrets}" | grep -q 'TOKEN'; then
  echo "✓ TOKEN 已存在，跳过"
else
  generated="$(openssl rand -hex 24 2>/dev/null || (date +%s | shasum | cut -d' ' -f1))"
  printf '%s' "${generated}" | "${WRANGLER[@]}" secret put TOKEN > /dev/null
  echo "✓ 已自动生成并设置 TOKEN（只显示这一次，请妥善保存）："
  printf '\n    %s\n\n' "${generated}"
fi

if printf '%s' "${secrets}" | grep -q 'UPSTREAM_KEY'; then
  echo "✓ UPSTREAM_KEY 已存在，跳过"
else
  printf '请输入 UPSTREAM_KEY（固定上游路由注入的密钥，直接回车跳过）：'
  read -r -s upstream_key || true
  echo ""
  if [ -n "${upstream_key:-}" ]; then
    printf '%s' "${upstream_key}" | "${WRANGLER[@]}" secret put UPSTREAM_KEY > /dev/null
    echo "✓ UPSTREAM_KEY 已设置"
  else
    echo "↷ 跳过 UPSTREAM_KEY：固定路由将不注入 Authorization，只透传客户端自带的头"
  fi
fi

step "5/5 完成"
domain="$(grep -oE 'pattern = "[^"]+"' wrangler.toml | head -1 | cut -d'"' -f2 || true)"
if [ -n "${domain}" ]; then
  echo "访问地址： https://${domain}"
  echo "健康检查： curl https://${domain}/health"
  echo "日志查看： bunx wrangler tail"
else
  echo "未从 wrangler.toml 读到域名，请在 Cloudflare 控制台确认访问地址"
fi
