@echo off
cd /d "%~dp0"
for /f "usebackq eol=# tokens=*" %%i in (".env") do set "%%i"
litellm --config litellm_config.yaml --port 4000