#!/bin/bash
cd "$(dirname "$0")"

# Загрузить переменные из .env
set -a
source .env
set +a

# Запустить LiteLLM (uv сам скачает его при первом запуске)
uvx --from "litellm[proxy]" litellm --config litellm_config.yaml --port 4000