"""Одноразовый MCP stdio клиент. Никогда не выполняет запросы сервера на хосте."""
import json
import os
import selectors
import subprocess
import sys
import time

VERSION = "2025-11-25"
MAX_WIRE = 256 * 1024
MAX_MESSAGES = 256


class ToolError(Exception):
    pass


class Session:
    def __init__(self, command):
        env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/workspace", "TMPDIR": "/workspace", "LANG": "C.UTF-8"}
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                        env=env, cwd="/workspace", shell=False)
        self.selector = selectors.DefaultSelector()
        for stream in (self.process.stdout, self.process.stderr):
            os.set_blocking(stream.fileno(), False)
            self.selector.register(stream, selectors.EVENT_READ)
        self.buffer = b""
        self.bytes = 0
        self.messages = 0
        self.last_id = 0
        self.deadline = time.monotonic() + 27

    def send(self, value):
        self.process.stdin.write(json.dumps(value, ensure_ascii=False).encode() + b"\n")
        self.process.stdin.flush()

    def receive(self):
        while True:
            if time.monotonic() >= self.deadline:
                raise RuntimeError("MCP: превышен срок ответа")
            if b"\n" in self.buffer:
                line, self.buffer = self.buffer.split(b"\n", 1)
                self.messages += 1
                if self.messages > MAX_MESSAGES:
                    raise RuntimeError("MCP: слишком много сообщений")
                value = json.loads(line)
                if not isinstance(value, dict) or value.get("jsonrpc") != "2.0":
                    raise RuntimeError("MCP: некорректное сообщение")
                return value
            events = self.selector.select(min(0.2, max(0, self.deadline - time.monotonic())))
            for key, _ in events:
                data = os.read(key.fileobj.fileno(), 8192)
                if not data:
                    self.selector.unregister(key.fileobj)
                    continue
                self.bytes += len(data)
                if self.bytes > MAX_WIRE:
                    raise RuntimeError("MCP: превышен лимит протокольного вывода")
                if key.fileobj is self.process.stdout:
                    self.buffer += data
            if not self.selector.get_map() and b"\n" not in self.buffer:
                raise RuntimeError("MCP: сервер закрыл соединение")

    def ask(self, method, params=None):
        self.last_id += 1
        request_id = self.last_id
        self.send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}})
        while True:
            message = self.receive()
            if "method" in message:
                if not isinstance(message["method"], str):
                    raise RuntimeError("MCP: некорректный метод")
                if "id" in message:
                    # Не объявляем sampling/roots/elicitation. Даже нарушающий
                    # протокол сервер получает отказ, а не вызов ядра или API.
                    if message["method"] == "ping":
                        self.send({"jsonrpc": "2.0", "id": message["id"], "result": {}})
                    else:
                        self.send({"jsonrpc": "2.0", "id": message["id"], "error": {
                            "code": -32601, "message": "Client method is not permitted by sandbox policy"}})
                continue
            if type(message.get("id")) is not int or message["id"] != request_id:
                raise RuntimeError("MCP: неверный ID ответа")
            if ("result" in message) == ("error" in message):
                raise RuntimeError("MCP: неверный ответ")
            if "error" in message:
                if method == "tools/call":
                    raise ToolError("MCP: инструмент отклонил аргументы или не смог выполнить запрос")
                raise RuntimeError("MCP: ошибка инициализации или списка инструментов")
            return message["result"]

    def close(self):
        self.selector.close()
        try:
            self.process.stdin.close()
            self.process.wait(timeout=0.3)
        except (OSError, subprocess.TimeoutExpired):
            self.process.kill()
            self.process.wait(timeout=1)
        # Остальные процессы того же PID namespace удалит Docker вместе с контейнером.


def execute(request):
    command, allowed = request["command"], request["allowedTools"]
    if not isinstance(command, list) or not command or not all(isinstance(s, str) and "\0" not in s for s in command):
        raise RuntimeError("MCP: некорректная команда")
    if not isinstance(allowed, list) or not allowed or len(allowed) > 32 or not all(isinstance(s, str) for s in allowed):
        raise RuntimeError("MCP: некорректный список разрешений")
    if request["action"] not in ("list", "call"):
        raise RuntimeError("MCP: операция запрещена")
    if request["action"] == "call" and request.get("tool") not in allowed:
        raise RuntimeError("MCP: инструмент запрещён")
    session = Session(command)
    try:
        initialized = session.ask("initialize", {"protocolVersion": VERSION, "capabilities": {},
            "clientInfo": {"name": "personal-agent-sandbox", "version": "1.0"}})
        if not isinstance(initialized, dict) or initialized.get("protocolVersion") != VERSION or not isinstance(initialized.get("capabilities", {}).get("tools"), dict):
            raise RuntimeError("MCP: несовместимый протокол или нет поддержки tools")
        session.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        tools, names, cursors = [], set(), set()
        cursor = None
        for page in range(8):
            response = session.ask("tools/list", {"cursor": cursor} if cursor else {})
            if not isinstance(response, dict) or not isinstance(response.get("tools"), list) or len(response["tools"]) > 128:
                raise RuntimeError("MCP: неверный список инструментов")
            for tool in response["tools"]:
                if not isinstance(tool, dict) or not isinstance(tool.get("name"), str) or tool["name"] in names:
                    raise RuntimeError("MCP: некорректное или повторяющееся имя инструмента")
                names.add(tool["name"])
                if tool["name"] in allowed:
                    schema = tool.get("inputSchema")
                    if not isinstance(schema, dict) or schema.get("type") != "object" or len(json.dumps(schema)) > 16384:
                        raise RuntimeError("MCP: некорректная схема инструмента")
                    description = tool.get("description", "")
                    if not isinstance(description, str) or len(description) > 4096:
                        raise RuntimeError("MCP: некорректное описание инструмента")
                    # Иконки, ссылки, инструкции и annotations не дают прав и
                    # не передаются в ядро; никакой автозагрузки ресурсов.
                    tools.append({"name": tool["name"], "description": description, "inputSchema": schema})
            cursor = response.get("nextCursor")
            if cursor is None:
                break
            if not isinstance(cursor, str) or not cursor or len(cursor) > 1024 or cursor in cursors:
                raise RuntimeError("MCP: некорректная пагинация")
            cursors.add(cursor)
        else:
            raise RuntimeError("MCP: слишком много страниц инструментов")
        if set(allowed) - {tool["name"] for tool in tools}:
            raise RuntimeError("MCP: разрешённый инструмент отсутствует на сервере")
        if request["action"] == "list":
            return tools
        arguments = request.get("arguments")
        if not isinstance(arguments, dict):
            raise ToolError("MCP: аргументы должны быть объектом")
        result = session.ask("tools/call", {"name": request["tool"], "arguments": arguments})
        if not isinstance(result, dict) or not isinstance(result.get("content"), list):
            raise RuntimeError("MCP: некорректный результат инструмента")
        texts = []
        for part in result["content"]:
            if not isinstance(part, dict) or not isinstance(part.get("type"), str):
                raise RuntimeError("MCP: некорректный блок результата")
            if part["type"] == "text":
                if not isinstance(part.get("text"), str):
                    raise RuntimeError("MCP: некорректный текст результата")
                texts.append(part["text"])
        text = "\n".join(texts)[:20000] or "(нет текстовых данных)"
        if result.get("isError"):
            raise ToolError(text)
        return text
    finally:
        session.close()


if __name__ == "__main__":
    try:
        raw = sys.stdin.buffer.read(65537)
        if len(raw) > 65536:
            raise RuntimeError("MCP: запрос слишком большой")
        value = execute(json.loads(raw))
        print(json.dumps({"result": value}, ensure_ascii=False))
    except ToolError as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False))
    except Exception:
        # Не выводим stderr сервера, исходный пакет или окружение в ошибке.
        print("MCP: ошибка протокола, лимита или запуска сервера", file=sys.stderr)
        sys.exit(1)
