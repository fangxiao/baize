#!/usr/bin/env bash
# 一键将 beisen-attendance Skill 软链安装到本机各主流 AI Agent 的技能目录
# 软链方式可让所有 Agent 共享同一个 /Users/admin/work/kaoqing/.beisen_session.json 登录态！

set -euo pipefail

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
SKILL_NAME="beisen-attendance"

TARGET_ROOTS=(
  "$HOME/.agents/skills"        # 通用标准 (Codex / OpenCode / Antigravity / Trae 等)
  "$HOME/.claude/skills"        # Claude Code
  "$HOME/.gemini/skills"        # Gemini CLI / Antigravity
  "$HOME/.cursor/skills"        # Cursor
)

for root in "${TARGET_ROOTS[@]}"; do
  mkdir -p "$root"
  ln -sfn "$SRC_DIR" "$root/$SKILL_NAME"
  echo "[已安装] $root/$SKILL_NAME -> $SRC_DIR"
done

echo ""
echo "全部完成！本机所有支持 Skill 的 Agent 现已共享北森考勤能力与同一份自动续期登录态。"
