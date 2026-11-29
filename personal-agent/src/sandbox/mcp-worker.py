"""Одноразовый MCP stdio клиент. Никогда не выполняет запросы сервера на хосте."""
import json
import os
import select
import selectors
import subprocess
import sys
import time

VERSION = "2025-11-25"
VERSIONS = {VERSION, "2025-06-18", "2024-11-05"}
MAX_WIRE = 256 * 1024
MAX_MESSAGES = 256
BROKER_CAPABILITY = "personal-agent/integrations"
BROKER_METHOD = "personal-agent/integrations/read"


def strict_json(raw):
    def pairs(items):
        value = {}
        for key, item in items:
            if key in value:
                raise RuntimeError("MCP: повторяющийся ключ JSON")
            value[key] = item
        return value

    def invalid_constant(_):
        raise RuntimeError("MCP: нечисловая JSON константа")

    return json.loads(raw.decode("utf-8") if isinstance(raw, bytes) else raw,
                      object_pairs_hook=pairs, parse_constant=invalid_constant)


def valid_id(value):
    return (type(value) is int and abs(value) <= 2**53 - 1) or (isinstance(value, str) and 0 < len(value) <= 128)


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
        self.request_deadline = self.deadline
        self.server_ids = set()
        self.broker_operation = None
        self.broker_id = 0
        os.set_blocking(self.process.stdin.fileno(), False)

    def send(self, value):
        data = json.dumps(value, ensure_ascii=False, allow_nan=False).encode() + b"\n"
        if len(data) > 65536:
            raise RuntimeError("MCP: исходящий пакет слишком большой")
        deadline = min(self.request_deadline, self.deadline, time.monotonic() + 3)
        while data:
            if time.monotonic() >= deadline:
                raise RuntimeError("MCP: сервер не читает stdin")
            if select.select([], [self.process.stdin], [], 0.1)[1]:
                try:
                    count = os.write(self.process.stdin.fileno(), data)
                    data = data[count:]
                except BlockingIOError:
                    pass

    def receive(self):
        while True:
            if time.monotonic() >= min(self.deadline, self.request_deadline):
                raise RuntimeError("MCP: превышен срок ответа")
            if b"\n" in self.buffer:
                line, self.buffer = self.buffer.split(b"\n", 1)
                self.messages += 1
                if self.messages > MAX_MESSAGES:
                    raise RuntimeError("MCP: слишком много сообщений")
                value = strict_json(line)
                if not isinstance(value, dict) or value.get("jsonrpc") != "2.0":
                    raise RuntimeError("MCP: некорректное сообщение")
                if "method" in value:
                    if set(value) - {"jsonrpc", "id", "method", "params"} or not isinstance(value["method"], str) or not 0 < len(value["method"]) <= 200:
                        raise RuntimeError("MCP: некорректный запрос")
                    if "params" in value and not isinstance(value["params"], dict):
                        raise RuntimeError("MCP: некорректные params")
                    if "id" in value:
                        if not valid_id(value["id"]) or value["id"] in self.server_ids:
                            raise RuntimeError("MCP: некорректный или повторный ID запроса")
                        self.server_ids.add(value["id"])
                else:
                    if set(value) - {"jsonrpc", "id", "result", "error"} or not valid_id(value.get("id")) or ("result" in value) == ("error" in value):
                        raise RuntimeError("MCP: некорректный ответ")
                    if "result" in value and not isinstance(value["result"], dict):
                        raise RuntimeError("MCP: результат должен быть объектом")
                    if "error" in value:
                        error = value["error"]
                        if not isinstance(error, dict) or set(error) - {"code", "message", "data"} or type(error.get("code")) is not int or not isinstance(error.get("message"), str):
                            raise RuntimeError("MCP: некорректная ошибка")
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
        self.request_deadline = min(self.deadline, time.monotonic() + (12 if method == "tools/call" else 8))
        self.last_id += 1
        request_id = self.last_id
        self.send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}})
        while True:
            message = self.receive()
            if "method" in message:
                if "id" in message:
                    # Не объявляем sampling/roots/elicitation. Даже нарушающий
                    # протокол сервер получает отказ, а не вызов ядра или API.
                    if message["method"] == "ping":
                        self.send({"jsonrpc": "2.0", "id": message["id"], "result": {}})
                    elif message["method"] == BROKER_METHOD and self.broker_operation and method == "tools/call":
                        self.broker_id += 1
                        if self.broker_id > 4:
                            raise RuntimeError("MCP: слишком много обращений к брокеру")
                        # Этот адаптер НЕ является границей разрешений: ядро повторно
                        # проверяет операцию/аргументы независимо от всего контейнера.
                        print(json.dumps({"id": self.broker_id, "broker": message.get("params", {})}), flush=True)
                        if not select.select([sys.stdin.buffer], [], [], 3)[0]:
                            raise RuntimeError("MCP: брокер не ответил")
                        reply = strict_json(sys.stdin.buffer.readline(32769))
                        if reply.get("id") != self.broker_id or ("result" in reply) == ("error" in reply):
                            raise RuntimeError("MCP: некорректный ответ брокера")
                        if "error" in reply:
                            self.send({"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32602, "message": "Broker request denied or unavailable"}})
                        else:
                            self.send({"jsonrpc": "2.0", "id": message["id"], "result": reply["result"]})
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
        try:
            self.process.stdin.close()
            deadline = time.monotonic() + 0.3
            # Учитываем вывод и после последнего ответа, пока сервер закрывается.
            # Повторный ответ/запрос после окончания операции не принимается.
            while True:
                while b"\n" in self.buffer:
                    line, self.buffer = self.buffer.split(b"\n", 1)
                    self.messages += 1
                    value = strict_json(line)
                    if self.messages > MAX_MESSAGES or not isinstance(value, dict) or value.get("jsonrpc") != "2.0" or set(value) - {"jsonrpc", "method", "params"} or not isinstance(value.get("method"), str) or not value["method"].startswith("notifications/") or ("params" in value and not isinstance(value["params"], dict)):
                        raise RuntimeError("MCP: лишнее сообщение после ответа")
                if not self.selector.get_map() or time.monotonic() >= deadline:
                    break
                for key, _ in self.selector.select(0.02):
                    data = os.read(key.fileobj.fileno(), 8192)
                    if not data:
                        self.selector.unregister(key.fileobj)
                        continue
                    self.bytes += len(data)
                    if self.bytes > MAX_WIRE:
                        raise RuntimeError("MCP: переполнение при завершении")
                    if key.fileobj is self.process.stdout:
                        self.buffer += data
            if self.buffer:
                raise RuntimeError("MCP: незавершённое сообщение")
            code = self.process.poll()
            if code is not None and code != 0:
                raise RuntimeError("MCP: аварийное завершение сервера")
        finally:
            if self.process.poll() is None:
                self.process.kill()
            self.process.wait(timeout=1)
            self.selector.close()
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
        broker_operation = request.get("brokerOperation")
        capabilities = {"experimental": {BROKER_CAPABILITY: {"operations": [broker_operation]}}} if broker_operation else {}
        initialized = session.ask("initialize", {"protocolVersion": VERSION, "capabilities": capabilities,
            "clientInfo": {"name": "personal-agent-sandbox", "version": "1.0"}})
        if initialized.get("protocolVersion") not in VERSIONS or not isinstance(initialized.get("capabilities"), dict) or not isinstance(initialized["capabilities"].get("tools"), dict):
            raise RuntimeError("MCP: несовместимый протокол или нет поддержки tools")
        info = initialized.get("serverInfo")
        if not isinstance(info, dict) or not all(isinstance(info.get(key), str) and 0 < len(info[key]) <= 200 for key in ("name", "version")):
            raise RuntimeError("MCP: отсутствует serverInfo")
        if broker_operation:
            if initialized["capabilities"].get("experimental", {}).get(BROKER_CAPABILITY) != {"operations": [broker_operation]}:
                raise RuntimeError("MCP: расширение брокера не согласовано")
            session.broker_operation = broker_operation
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
        if not isinstance(result.get("content"), list) or len(result["content"]) > 128 or ("isError" in result and type(result["isError"]) is not bool) or ("structuredContent" in result and not isinstance(result["structuredContent"], dict)):
            raise RuntimeError("MCP: некорректный результат инструмента")
        texts = []
        for part in result["content"]:
            if not isinstance(part, dict) or not isinstance(part.get("type"), str):
                raise RuntimeError("MCP: некорректный блок результата")
            if part["type"] == "text":
                if not isinstance(part.get("text"), str):
                    raise RuntimeError("MCP: некорректный текст результата")
                texts.append(part["text"])
            else:
                raise RuntimeError("MCP: поддерживаются только текстовые результаты")
        text = "\n".join(texts) or "(нет текстовых данных)"
        if len(text.encode()) > 32768:
            raise RuntimeError("MCP: результат слишком большой")
        if result.get("isError"):
            raise ToolError(text)
        return text
    finally:
        session.close()


if __name__ == "__main__":
    try:
        raw = sys.stdin.buffer.readline(65537)
        if len(raw) > 65536:
            raise RuntimeError("MCP: запрос слишком большой")
        value = execute(strict_json(raw))
        print(json.dumps({"result": value}, ensure_ascii=False, allow_nan=False), flush=True)
    except ToolError as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False))
    except Exception:
        # Не выводим stderr сервера, исходный пакет или окружение в ошибке.
        print("MCP: ошибка протокола, лимита или запуска сервера", file=sys.stderr)
        sys.exit(1)
