FROM python:3.13-alpine@sha256:9ef1a599f863231c3d91e941389bfdc4a2d6070557243d54df1a4e57015b960e
COPY mcp-probe.py /opt/mcp-probe.py
RUN mkdir /workspace
WORKDIR /workspace
USER 10001:10001
ENTRYPOINT ["python3", "-I", "-B", "/opt/mcp-probe.py"]
