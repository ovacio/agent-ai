FROM ghcr.io/astral-sh/uv:python3.13-alpine AS builder
WORKDIR /opt/mcp
ENV UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=copy UV_CONCURRENT_DOWNLOADS=1
COPY pyproject.toml uv.lock README.md ./
COPY src ./src
RUN uv sync --locked --no-dev --no-editable --python /usr/local/bin/python3

FROM python:3.13-alpine
COPY --from=builder /opt/mcp/.venv /opt/mcp/.venv
RUN mkdir /workspace
WORKDIR /workspace
USER 10001:10001
ENTRYPOINT ["/opt/mcp/.venv/bin/python", "-I", "-B", "-m", "mcp_server_time"]
