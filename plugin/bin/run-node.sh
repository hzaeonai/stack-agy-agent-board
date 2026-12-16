#!/usr/bin/env bash
set -euo pipefail

find_node() {
  local c
  for c in /opt/homebrew/bin/node /usr/local/bin/node; do
    [ -x "$c" ] && { printf '%s\n' "$c"; return 0; }
  done
  if command -v node >/dev/null 2>&1; then command -v node; return 0; fi
  for c in "${HOME}/.volta/bin" "${HOME}/.fnm/aliases/default/bin" "${HOME}/.local/share/fnm/aliases/default/bin"; do
    [ -x "${c}/node" ] && { printf '%s\n' "${c}/node"; return 0; }
  done
  if [ -d "${HOME}/.nvm/versions/node" ]; then
    local latest
    latest="$(ls -1d "${HOME}/.nvm/versions/node"/v*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
    [ -n "$latest" ] && [ -x "$latest" ] && { printf '%s\n' "$latest"; return 0; }
  fi
  return 1
}

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "stack-agy-agent-board: 未找到 node 可执行文件（需要 Node 22.13+）" >&2
  exit 127
fi
exec "$NODE_BIN" --disable-warning=ExperimentalWarning "$@"
