#!/usr/bin/env bash
set -euo pipefail

ROOT="/Users/admin/work/kaoqing"

echo "=== 1/2 执行发布前自动化自测门禁 ==="
node "$ROOT/scripts/selftest.mjs"

echo "=== 2/2 自测全部通过，开始部署 Cloudflare Pages 热更 ==="
wrangler pages deploy "$ROOT/web-app" --project-name=xiaoyi-plugin --branch=main --commit-dirty=true
