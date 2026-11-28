#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
if ! command -v docker >/dev/null; then
  echo 'Для запуска шлюза установите Docker с Docker Compose.' >&2
  exit 127
fi
exec docker compose --parallel 1 --env-file "${GATEWAY_ENV_FILE:-gateway.env}" -f compose.gateway.yaml up
