@echo off
setlocal
cd /d "%~dp0"
where docker >nul 2>&1 || (echo Docker with Docker Compose is required. 1>&2 & exit /b 127)
if not defined GATEWAY_ENV_FILE set "GATEWAY_ENV_FILE=gateway.env"
docker compose --parallel 1 --env-file "%GATEWAY_ENV_FILE%" -f compose.gateway.yaml up
exit /b %errorlevel%
