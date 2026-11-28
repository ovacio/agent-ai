// Настройки агента.
// Bun сам читает файл .env при запуске, поэтому значения уже лежат в process.env.
// Если какой-то настройки в .env нет — берём значение после ||.

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

export const config = {
  gatewayUrl: process.env.GATEWAY_URL || "http://localhost:4000", // адрес LiteLLM
  gatewayKey: process.env.GATEWAY_KEY || "", // пароль от LiteLLM
  gatewayTimeoutMs: Number(process.env.GATEWAY_TIMEOUT_MS || 65000),
  model: process.env.MODEL || "main", // имя модели из litellm_config.yaml
  workspace: resolve(process.env.WORKSPACE || "./workspace"), // папка, где работает агент
  maxSteps: Number(process.env.MAX_STEPS || 25), // сколько раз подряд можно звать модель
  maxTokensUsed: Number(process.env.MAX_TOKENS_USED), // максимум токенов за чат
  contextLimit: Number(process.env.CONTEXT_LIMIT || 20000), // при каком размере истории сжимать (токены)
  keepMessages: Number(process.env.KEEP_MESSAGES || 6), // сколько последних сообщений не трогать
  compactModel: process.env.COMPACT_MODEL || "cheap",
};

// Создаём рабочую папку, если её ещё нет
mkdirSync(config.workspace, { recursive: true });
