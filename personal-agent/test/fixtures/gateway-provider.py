"""Локальный OpenAI-совместимый имитатор. Не вызывает никакие внешние API."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import threading

calls = []
lock = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass  # Не записываем Authorization, исходный текст или токены.

    def reply(self, status, body):
        raw = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        with lock:
            self.reply(200, {"calls": list(calls)})

    def do_POST(self):
        if self.headers.get("Authorization") != "Bearer " + os.environ["TEST_PROVIDER_KEY"]:
            return self.reply(401, {"error": {"message": "Invalid test credential"}})
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        model = body["model"]
        with lock:
            calls.append({"model": model, "path": self.path})
        if self.path == "/v1/embeddings":
            return self.reply(200, {"object": "list", "model": model,
                "data": [{"object": "embedding", "index": i, "embedding": [1.0, 0.0, float(i)]}
                         for i, _ in enumerate(body["input"])],
                "usage": {"prompt_tokens": 8, "total_tokens": 8}})
        if model == "main" and any("force-fallback" in str(m.get("content", "")) for m in body["messages"]):
            return self.reply(503, {"error": {"message": "Simulated provider outage", "type": "server_error"}})
        self.reply(200, {"id": "chatcmpl-test-" + os.urandom(8).hex(), "object": "chat.completion", "created": 1,
            "model": model, "choices": [{"index": 0, "message": {"role": "assistant", "content": "mock:" + model}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}})


ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
