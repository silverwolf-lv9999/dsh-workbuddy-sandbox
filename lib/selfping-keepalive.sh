#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
# SPDX-FileCopyrightText: 2026 silverwolf-lv9999
# WorkBuddy sandbox self-ping keepalive (installed by wb_keepalive action=deploy).
# Every 60s: local envd ListDir + local ACP + public sandbox-proxy health,
# so the platform control plane keeps seeing activity and the VM is not
# reclaimed after ~12-15 min idle.
set -u
OPS=/workspace/keepalive
CONV="${CONV:-__WB_CONV__}"
[ -z "$CONV" ] && [ -f "$OPS/.conv-id" ] && CONV=$(cat "$OPS/.conv-id")
if [ -z "$CONV" ]; then
  echo "$(date -u +%FT%TZ) FATAL CONV 未解析：既无 CONV 也无 $OPS/.conv-id" >&2
  exit 2
fi
mkdir -p "$OPS/logs"
[ -f "$OPS/.conv-id" ] || printf '%s\n' "$CONV" >"$OPS/.conv-id"
BASE="${BASE:-workbuddy.agentos-worker.net}"
PUBH="${PUB_HOST:-8080-${CONV}.${BASE}}"
LOG="$OPS/keepalive.log"
MARK="$OPS/.uptime-marker"

# 单实例保护（profile.d 钩子与 supervisord 可能同时尝试启动）
if [ -f "$OPS/.keepalive.pid" ] && kill -0 "$(cat "$OPS/.keepalive.pid" 2>/dev/null)" 2>/dev/null; then
  exit 0
fi
echo $$ >"$OPS/.keepalive.pid"

code() {
  c=$(curl -s -o /dev/null -w '%{http_code}' --max-time 12 "$1" 2>/dev/null)
  case "$c" in ''|*[!0-9]*) c=000 ;; esac
  printf '%s' "$c"
}
post_code() {
  c=$(curl -s -o /dev/null -w '%{http_code}' --max-time 12 -X POST "$1" \
      -H 'Content-Type: application/json' -H 'Connect-Protocol-Version: 1' -d "$2" 2>/dev/null)
  case "$c" in ''|*[!0-9]*) c=000 ;; esac
  printf '%s' "$c"
}
acp_code() {
  # SSE 流不会自己结束；--max-time 到点 curl 退 28，但 HTTP 码已经拿到了
  c=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H 'Accept: text/event-stream' "$1" 2>/dev/null)
  case "$c" in ''|*[!0-9]*) c=000 ;; esac
  printf '%s' "$c"
}

echo "$(date -u +%FT%TZ) self-ping keepalive start pid=$$ conv=$CONV interval=60s" >>"$LOG"

while :; do
  UP=$(cut -d' ' -f1 /proc/uptime)
  HOST=$(hostname)
  ENVDDIR=$(post_code "http://127.0.0.1:49983/filesystem.Filesystem/ListDir" '{"path":"/workspace","depth":1}')
  ACP=$(acp_code "http://127.0.0.1:65225/acp")
  SPROXY=$(code "https://9090-${CONV}.${BASE}/health")
  EDGE=$(code "https://$PUBH/healthz")
  PUBPAGE=$(code "https://$PUBH/")
  # envd=本地环回 49983（真正的平台侧活动信号）
  # sproxy=平台 sandbox-proxy 9090；edge=边缘 healthz；pubpage=8080 根路径
  printf '%s up=%s host=%s envd=%s acp=%s sproxy=%s edge=%s pubpage=%s\n' \
    "$(date -u +%FT%TZ)" "$UP" "$HOST" "$ENVDDIR" "$ACP" "$SPROXY" "$EDGE" "$PUBPAGE" >>"$LOG"
  printf '%s:%s\n' "$HOST" "$UP" >"$MARK"
  sleep 60
done
