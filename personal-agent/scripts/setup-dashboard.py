"""Явная настройка Grafana оператором; не выполняется при запуске агента."""
import os
from pathlib import Path
import re
import secrets
import subprocess

root = Path(__file__).resolve().parent.parent
os.chdir(root)
settings = root / "grafana.env"
if not settings.exists():
    raw = "# Локальные секреты Grafana, файл не коммитится.\n"
    raw += "GRAFANA_ADMIN_PASSWORD=" + secrets.token_hex(24) + "\n"
    raw += "GRAFANA_DB_PASSWORD=" + secrets.token_hex(24) + "\n"
    raw += "GRAFANA_PORT=3000\n"
    with os.fdopen(os.open(settings, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as file:
        file.write(raw)
if settings.is_symlink() or not settings.is_file():
    raise SystemExit("grafana.env должен быть обычным файлом")
values = {}
for line in settings.read_text().splitlines():
    if "=" in line and not line.lstrip().startswith("#"):
        name, value = line.split("=", 1)
        values[name.strip()] = value.strip()
password = values.get("GRAFANA_DB_PASSWORD", "")
if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", password):
    raise SystemExit("Нужен отдельный пароль GRAFANA_DB_PASSWORD длиной 32–128 символов")
sql = """
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_grafana') THEN
    CREATE ROLE agent_grafana LOGIN;
  END IF;
END $$;
ALTER ROLE agent_grafana WITH NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE agent_grafana PASSWORD '%s';
ALTER ROLE agent_grafana SET default_transaction_read_only = on;
ALTER ROLE agent_grafana SET statement_timeout = '5s';
GRANT CONNECT ON DATABASE litellm TO agent_grafana;
""" % password
sql += (root / "gateway/dashboard-view.sql").read_text()
result = subprocess.run(["docker", "compose", "--env-file", "gateway.env", "-f", "compose.gateway.yaml",
                         "exec", "-T", "db", "psql", "-v", "ON_ERROR_STOP=1", "-U", "litellm", "-d", "litellm"],
                        input=sql, text=True, capture_output=True)
if result.returncode:
    # Не выводим SQL с паролем даже при ошибке PostgreSQL.
    raise SystemExit("Не удалось настроить доступ Grafana. Проверьте, что база шлюза запущена и миграции LiteLLM завершены.")
print("✓ Создан пользователь agent_grafana: чтение только представления agent_monitoring.llm_usage.")
print("✓ Секреты сохранены в grafana.env; значения не выводятся.")
print("Следующий шаг: docker compose --env-file gateway.env --env-file grafana.env -f compose.gateway.yaml -f compose.dashboard.yaml up -d --pull never grafana")
