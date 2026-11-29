"""Проверка живого дашборда и прав источника. Не вызывает модели."""
import base64
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import subprocess
import time
import urllib.request

root = Path(__file__).resolve().parent.parent
os.chdir(root)
settings = dict(line.split("=", 1) for line in (root / "grafana.env").read_text().splitlines()
                if "=" in line and not line.lstrip().startswith("#"))
origin = "http://127.0.0.1:" + settings.get("GRAFANA_PORT", "3000")
authorization = "Basic " + base64.b64encode(("admin:" + settings["GRAFANA_ADMIN_PASSWORD"]).encode()).decode()
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def api(path, body=None):
    request = urllib.request.Request(origin + path, data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Authorization": authorization, "Content-Type": "application/json"})
    with opener.open(request, timeout=15) as response:
        return json.loads(response.read())


for attempt in range(30):
    try:
        dashboard = api("/api/dashboards/uid/agent-llm")["dashboard"]
        break
    except Exception:
        if attempt == 29:
            raise SystemExit("Grafana ещё не готова или неверный пароль администратора; проверьте контейнер и grafana.env")
        time.sleep(1)
assert api("/api/datasources/uid/agent-postgres/health")["status"] == "OK"
print("✓ Grafana и PostgreSQL datasource доступны, дашборд загружен.")
now = datetime.now(timezone.utc)
time_range = {"from": (now - timedelta(hours=24)).isoformat(), "to": now.isoformat()}
total = 0
for panel in dashboard["panels"]:
    for target in panel.get("targets", []):
        response = api("/api/ds/query", {"from": str(int((now - timedelta(hours=24)).timestamp() * 1000)),
            "to": str(int(now.timestamp() * 1000)), "range": {**time_range, "raw": {"from": "now-24h", "to": "now"}},
            "queries": [{**target, "intervalMs": 3600000, "maxDataPoints": 1000}]})
        result = response["results"]["A"]
        if result.get("error") or result.get("status", 200) >= 400:
            raise SystemExit("Ошибка SQL панели: " + panel["title"])
        assert "frames" in result
        if panel["id"] == 2:
            total = result["frames"][0]["data"]["values"][0][0]
        print("✓ Панель: " + panel["title"])

def sql(query):
    env = {**os.environ, "PGPASSWORD": settings["GRAFANA_DB_PASSWORD"]}
    return subprocess.run(["docker", "compose", "--env-file", "gateway.env", "-f", "compose.gateway.yaml",
        "exec", "-T", "-e", "PGPASSWORD", "db", "psql", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1",
        "-U", "agent_grafana", "-d", "litellm", "-At"], input=query, text=True, env=env, capture_output=True)

result = sql("SELECT coalesce(sum(total_tokens),0) FROM agent_monitoring.llm_usage WHERE time >= now() - interval '24 hours';")
assert result.returncode == 0
assert int(result.stdout.strip()) == total, "Значение панели должно совпадать с БД"
assert sql('SELECT token FROM public."LiteLLM_VerificationToken" LIMIT 1;').returncode != 0
assert sql("INSERT INTO agent_monitoring.llm_usage (route) VALUES ('forbidden');").returncode != 0
assert sql("SET default_transaction_read_only=off; CREATE TABLE public.grafana_forbidden_probe(x int);").returncode != 0
print("✓ Показания панели совпадают с БД: " + str(total) + " токенов за 24 часа.")
print("✓ Пользователь Grafana не может читать ключи, записывать данные или создавать таблицы.")
print("Модель не вызывалась. Дашборд: " + origin + "/d/agent-llm")
