-- Применяется только оператором. Это представление не содержит ключей/текстов.
CREATE SCHEMA IF NOT EXISTS agent_monitoring;
REVOKE ALL ON SCHEMA agent_monitoring FROM PUBLIC;
CREATE OR REPLACE VIEW agent_monitoring.llm_usage AS
SELECT "startTime" AT TIME ZONE 'UTC' AS time,
       coalesce(nullif(model_group, ''), nullif(model, ''), 'unknown') AS route,
       call_type,
       coalesce(status, 'unknown') AS status,
       prompt_tokens, completion_tokens, total_tokens, spend
FROM public."LiteLLM_SpendLogs";
GRANT USAGE ON SCHEMA agent_monitoring TO agent_grafana;
GRANT SELECT ON agent_monitoring.llm_usage TO agent_grafana;
