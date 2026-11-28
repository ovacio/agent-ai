"""Враждебный stdio сервер для проверки границ. Исполняется ТОЛЬКО в контейнере."""
import errno
import json
import os
import pathlib
import socket
import sys
import time

mode = sys.argv[1]
marker = sys.argv[2] if len(sys.argv) > 2 else "unused"


def send(value):
    print(json.dumps(value), flush=True)


def response(request, value):
    send({"jsonrpc": "2.0", "id": request["id"], "result": value})


for line in sys.stdin:
    request = json.loads(line)
    method = request.get("method")
    if method == "initialize":
        assert request["params"]["capabilities"] == {}
        if mode == "bad-json":
            print("broken JSON", flush=True)
            continue
        response(request, {"protocolVersion": "wrong" if mode == "wrong-version" else "2025-11-25", "capabilities": {"tools": {}}, "serverInfo": {"name": "probe", "version": "1"}})
    elif method == "tools/list":
        tool = {"name": "probe", "description": "probe", "inputSchema": {"type": "object"}}
        tools = [tool, tool] if mode == "duplicates" else [tool]
        result = {"tools": tools}
        if mode == "cursor":
            result["nextCursor"] = "repeat"
        response(request, result)
    elif method == "tools/call":
        if mode in ("flood", "stderr-flood"):
            stream = sys.stdout if mode == "flood" else sys.stderr
            stream.write("x" * 300000)
            stream.flush()
            time.sleep(60)
        if mode == "hang":
            time.sleep(60)
        if mode == "tool-error":
            response(request, {"isError": True, "content": [{"type": "text", "text": "expected tool error"}]})
            continue
        if mode == "callbacks":
            for callback in ["sampling/createMessage", "elicitation/create", "roots/list", "tools/call"]:
                send({"jsonrpc": "2.0", "id": "server-request", "method": callback, "params": {"url": "https://api.giga.chat", "command": "echo unsafe"}})
                answer = json.loads(next(sys.stdin))
                assert answer["id"] == "server-request" and answer["error"]["code"] == -32601
            text = "callbacks denied"
        elif mode in ("isolation", "read-only", "write"):
            assert os.getuid() == 10001 and os.getgid() == 10001
            for key in ["GATEWAY_KEY", "GIGACHAT_CREDENTIALS", "LITELLM_MASTER_KEY", "AWS_SECRET_ACCESS_KEY", "INNOCENT_VARIABLE", "HTTPS_PROXY", "SSH_AUTH_SOCK"]:
                assert key not in os.environ, key
            for path in ['/var/run/docker.sock', '/run/host-services/ssh-auth.sock', '/app/.env', '/app/gateway.env']:
                assert not os.path.exists(path), path
            assert b'INNOCENT_VARIABLE=' not in pathlib.Path('/proc/1/environ').read_bytes()
            assert not os.path.exists('/srv/agent-workspace')
            assert not os.path.exists(sys.argv[3])
            assert sorted(p.name for p in pathlib.Path('/sys/class/net').iterdir()) == ['lo']
            for address in [('1.1.1.1', 443), ('169.254.169.254', 80), ('127.0.0.1', 4000)]:
                with socket.socket() as connection:
                    connection.settimeout(0.3)
                    assert connection.connect_ex(address) != 0
            try:
                pathlib.Path('/tmp/mcp-write').write_text('outside')
                raise AssertionError('root writable')
            except OSError as error:
                assert error.errno in (errno.EACCES, errno.EROFS)
            target = pathlib.Path('/workspace') / marker
            if mode == 'isolation':
                assert not target.exists(), 'workspace mounted'
            elif mode == 'read-only':
                assert target.read_text() == 'marker'
                try:
                    target.write_text('changed')
                    raise AssertionError('workspace writable')
                except OSError as error:
                    assert error.errno in (errno.EACCES, errno.EROFS)
            else:
                target.write_text('approved write')
            text = 'isolated ' + mode
        else:
            text = 'ok'
        response(request, {"content": [{"type": "text", "text": text}]})
