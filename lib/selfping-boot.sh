#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
# SPDX-FileCopyrightText: 2026 silverwolf-lv9999
# Idempotent fallback bootstrap: start the self-ping keepalive detached if absent.
set -u
OPS=/workspace/keepalive
mkdir -p "$OPS/logs"
if [ -f "$OPS/.keepalive.pid" ] && kill -0 "$(cat "$OPS/.keepalive.pid" 2>/dev/null)" 2>/dev/null; then
  exit 0
fi
setsid nohup sh "$OPS/keepalive.sh" >>"$OPS/logs/keepalive.out" 2>&1 </dev/null &
exit 0
