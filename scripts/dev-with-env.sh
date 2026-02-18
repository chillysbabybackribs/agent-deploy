#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

load_env_file() {
  local file="$1"
  if [[ -f "$file" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$file"
    set +a
    echo "[dev-env] loaded $file"
  fi
}

load_env_file ".env"
load_env_file ".env.runtime"
load_env_file ".env.local"

if [[ "${MCP_SHELL_SERVER_CMD:-}" == *"/absolute/path/to/your-shell-mcp-server.js"* ]]; then
  echo "[dev-env] MCP_SHELL_SERVER_CMD is still the example placeholder; disabling shell MCP."
  unset MCP_SHELL_SERVER_CMD
fi

if [[ -z "${MCP_FILESYSTEM_SERVER_CMD:-}" ]]; then
  echo "[dev-env] MCP_FILESYSTEM_SERVER_CMD is not set (filesystem MCP disabled)."
fi
if [[ -z "${MCP_SHELL_SERVER_CMD:-}" ]]; then
  echo "[dev-env] MCP_SHELL_SERVER_CMD is not set (shell MCP disabled)."
fi

npm run build:main
exec ./node_modules/.bin/electron . --use-gl=desktop
