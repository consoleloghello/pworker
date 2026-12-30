#!/usr/bin/env bash
# 本地冒烟测试：启动 wrangler dev，然后用 curl 逐项验证核心行为。
# 不需要真实 Cloudflare 账号；不依赖外网（联网项仅作提示，不影响结果）。
set -uo pipefail

cd "$(dirname "$0")/.."

PORT="${PORT:-8787}"
BASE="http://127.0.0.1:${PORT}"
LOG=".wrangler-smoke.log"
CREATED_DEV_VARS=0
BODY="$(mktemp)"
SERVER_PID=""

cleanup() {
  if [ "${CREATED_DEV_VARS}" = "1" ]; then
    rm -f .dev.vars
  fi
  if [ -n "${SERVER_PID}" ] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill "${SERVER_PID}" 2>/dev/null || true
    wait "${SERVER_PID}" 2>/dev/null || true
  fi
  rm -f "$LOG" "$BODY"
}
trap cleanup EXIT

generate_token() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 16
  else
    date +%s | shasum | cut -d' ' -f1
  fi
}

if [ ! -f .dev.vars ]; then
  TOKEN="$(generate_token)"
  printf 'TOKEN=%s\nUPSTREAM_KEY=\n' "${TOKEN}" > .dev.vars
  CREATED_DEV_VARS=1
  echo "→ 未找到 .dev.vars，已临时生成随机 TOKEN（脚本结束后会自动删除）"
fi

TOKEN="$(grep -E '^TOKEN=' .dev.vars | head -1 | cut -d= -f2-)"
if [ -z "${TOKEN}" ]; then
  echo "✗ .dev.vars 里 TOKEN 为空，请先填入一个随机串（例如 openssl rand -hex 24）"
  exit 1
fi

echo "→ 启动 wrangler dev（端口 ${PORT}，日志 ${LOG}）..."
bunx wrangler dev --port "${PORT}" --ip 127.0.0.1 > "${LOG}" 2>&1 &
SERVER_PID=$!

ready=0
for _ in $(seq 1 90); do
  if curl -s -o /dev/null "${BASE}/health" 2>/dev/null; then
    ready=1
    break
  fi
  if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
    break
  fi
  sleep 1
done

if [ "${ready}" != "1" ]; then
  echo "✗ wrangler dev 未能启动，日志："
  cat "${LOG}"
  exit 1
fi

PASS=0
FAIL=0

# check <名称> <期望状态码> <body 应包含的子串，留空不检查> -- <curl 参数...>
check() {
  local name="$1" expect_status="$2" expect_substr="$3"
  shift 4
  local status ok=1
  status="$(curl -sS -o "${BODY}" -w '%{http_code}' "$@" 2>>"${LOG}" || true)"
  [ "${status}" = "${expect_status}" ] || ok=0
  if [ -n "${expect_substr}" ] && ! grep -qF -- "${expect_substr}" "${BODY}"; then
    ok=0
  fi
  if [ "${ok}" = "1" ]; then
    PASS=$((PASS + 1))
    printf '  ✓ %-46s [%s]\n' "${name}" "${status}"
  else
    FAIL=$((FAIL + 1))
    printf '  ✗ %-46s [%s] 期望状态 [%s] body 含 [%s]\n' "${name}" "${status}" "${expect_status}" "${expect_substr}"
    printf '      body: %s\n' "$(head -c 300 "${BODY}" | tr '\n' ' ')"
  fi
}

# check_header <名称> <期望状态码> <响应头应包含的子串（忽略大小写）> -- <curl 参数...>
check_header() {
  local name="$1" expect_status="$2" expect_substr="$3"
  shift 4
  local out status ok=1
  out="$(curl -sS -D - -o "${BODY}" -w '\n%{http_code}' "$@" 2>>"${LOG}" || true)"
  status="$(printf '%s' "${out}" | tail -n1)"
  [ "${status}" = "${expect_status}" ] || ok=0
  printf '%s' "${out}" | grep -qiF -- "${expect_substr}" || ok=0
  if [ "${ok}" = "1" ]; then
    PASS=$((PASS + 1))
    printf '  ✓ %-46s [%s]\n' "${name}" "${status}"
  else
    FAIL=$((FAIL + 1))
    printf '  ✗ %-46s [%s] 期望状态 [%s] 响应头含 [%s]\n' "${name}" "${status}" "${expect_status}" "${expect_substr}"
    printf '      headers: %s\n' "$(printf '%s' "${out}" | tr '\n' ' ' | head -c 400)"
  fi
}

AUTH=(-H "X-Token: ${TOKEN}")
ENCODED_GH="https%3A%2F%2Fapi.github.com%2Fuser"

echo ""
echo "── 公开端点与预检 ──"
check "GET /health 公开可访问" 200 '"ok":true' -- "${BASE}/health"
check "POST /echo 公开并回显 body" 200 'hello-from-smoke' -- \
  -X POST -H 'content-type: text/plain' --data 'hello-from-smoke' "${BASE}/echo"
check_header "OPTIONS 预检返回 204 + CORS 允许头" 204 'access-control-allow-origin: *' -- \
  -X OPTIONS -H 'access-control-request-headers: x-token' "${BASE}/proxy?url=${ENCODED_GH}"

echo ""
echo "── 鉴权 ──"
check "/proxy 不带 token → 401" 401 '"error":"unauthorized"' -- "${BASE}/proxy?url=${ENCODED_GH}"
check "/proxy 错误 token → 401" 401 '"error":"unauthorized"' -- \
  -H 'X-Token: wrong-token' "${BASE}/proxy?url=${ENCODED_GH}"
check "未知路径不带 token → 401" 401 '"error":"unauthorized"' -- "${BASE}/nope"
check "未知路径带 token → 404" 404 '"error":"not_found"' -- "${AUTH[@]}" "${BASE}/nope"

echo ""
echo "── /proxy 参数校验与白名单 ──"
check "缺少 url 参数 → 400 missing_url" 400 '"error":"missing_url"' -- "${AUTH[@]}" "${BASE}/proxy"
check "http 协议 → 400 invalid_url" 400 '"error":"invalid_url"' -- \
  "${AUTH[@]}" "${BASE}/proxy?url=http%3A%2F%2Fapi.github.com%2Fuser"
check "非白名单主机 → 403 host_not_allowed" 403 '"error":"host_not_allowed"' -- \
  "${AUTH[@]}" "${BASE}/proxy?url=https%3A%2F%2Fevil.example.net%2Fx"
check "replace 参数格式错误 → 400 invalid_param" 400 '"error":"invalid_param"' -- \
  "${AUTH[@]}" "${BASE}/proxy?url=${ENCODED_GH}&replace=noarrow"
check "token 走 ?token= 查询参数也可以" 404 '"error":"not_found"' -- "${BASE}/nope?token=${TOKEN}"

echo ""
echo "── 联网测试（取决于本机网络，仅提示结果） ──"
# /zen 不需要 GitHub 登录，返回 200 + 一句话；用来验证 /proxy 能真正打通上游
online_proxy="$(curl -sS -o "${BODY}" -w '%{http_code}' \
  "${AUTH[@]}" "${BASE}/proxy?url=https%3A%2F%2Fapi.github.com%2Fzen" 2>>"${LOG}" || true)"
if [ "${online_proxy}" = "200" ]; then
  PASS=$((PASS + 1))
  printf '  ✓ %-46s [200] %s\n' "/proxy → https://api.github.com/zen" "$(head -c 60 "${BODY}")"
elif grep -qF '"error":"' "${BODY}"; then
  FAIL=$((FAIL + 1))
  printf '  ✗ %-46s [%s] 白名单内的主机被 Worker 自己拒绝了：%s\n' "/proxy → https://api.github.com/zen" "${online_proxy}" "$(head -c 200 "${BODY}")"
else
  printf '  · %-46s [%s] 离线/上游不可达，跳过\n' "/proxy → https://api.github.com/zen" "${online_proxy}"
fi

echo ""
echo "════════════════════════════════════════════════════"
echo "  通过 ${PASS} 项，失败 ${FAIL} 项"
echo "════════════════════════════════════════════════════"
[ "${FAIL}" = "0" ]
