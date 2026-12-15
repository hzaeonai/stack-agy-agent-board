#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
PLUGIN_SRC="${REPO_DIR}/plugin"
TARGET_DIR="${HOME}/.gemini/config/plugins"
TARGET_LINK="${TARGET_DIR}/stack-agy-agent-board"

if [ ! -f "${PLUGIN_SRC}/dist/app.html" ]; then
  echo "未找到 ${PLUGIN_SRC}/dist/app.html，请先运行 npm run build" >&2
  exit 1
fi

mkdir -p "${TARGET_DIR}"
if [ -L "${TARGET_LINK}" ]; then
  rm "${TARGET_LINK}"
elif [ -e "${TARGET_LINK}" ]; then
  echo "目标已存在且非软链接，请先手动处理：${TARGET_LINK}" >&2
  exit 1
fi

ln -s "${PLUGIN_SRC}" "${TARGET_LINK}"
echo "已挂载插件软链接：${TARGET_LINK} -> ${PLUGIN_SRC}"
bash "${TARGET_LINK}/bin/run-node.sh" -v
echo "启动器自检通过。请在 Antigravity 中确认插件已启用，并重启对应 MCP Server。"
