-- Метрика: gateway_tokens_per_hour. Источник: PostgreSQL LiteLLM.
-- Единица: токены / час, разрез: route. Без текстов запросов и ключей.
-- Время SQL-сессии задаётся явно, чтобы графики были сопоставимы.
SET TIME ZONE 'UTC';
SELECT date_trunc('hour', "startTime") AS time,
       coalesce(nullif(model_group, ''), nullif(model, ''), 'unknown') AS route,
       sum(total_tokens)::bigint AS tokens
FROM "LiteLLM_SpendLogs"
WHERE "startTime" >= CURRENT_TIMESTAMP - INTERVAL '24 hours'
  AND total_tokens > 0
GROUP BY 1, 2
ORDER BY 1, 2;
