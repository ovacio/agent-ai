"""Локальный OpenAI-совместимый сервис эмбеддингов для LiteLLM."""
import json
from http.server import BaseHTTPRequestHandler, HTTPServer

import numpy as np
from fastembed import TextEmbedding
from tokenizers import Tokenizer

MODEL = "local-multilingual-minilm-faf4aa42-v1"
MODEL_PATH = "/models"
# Веса и токенизатор подготовлены при сборке. Загрузка при старте запрещена.
model = TextEmbedding(
    "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
    specific_model_path=MODEL_PATH,
    local_files_only=True,
    threads=2,
    providers=["CPUExecutionProvider"],
)
tokenizer = Tokenizer.from_file(MODEL_PATH + "/tokenizer.json")
tokenizer.no_truncation()
tokenizer.no_padding()


def embed(texts):
    windows = []
    counts = []
    total_tokens = 0
    for text in texts:
        ids = tokenizer.encode(text, add_special_tokens=False).ids
        if not ids:
            raise ValueError("Текст не содержит токенов")
        total_tokens += len(ids)
        # Модель принимает 128 токенов. Длинные записи обрабатываем целиком
        # окнами с перекрытием, затем усредняем их векторы.
        parts = [tokenizer.decode(ids[start:start + 112]) for start in range(0, len(ids), 96)]
        windows.extend(parts)
        counts.append(len(parts))
    vectors = list(model.embed(windows, batch_size=8))
    result = []
    offset = 0
    for count in counts:
        vector = np.mean(vectors[offset:offset + count], axis=0)
        norm = float(np.linalg.norm(vector))
        if not np.isfinite(norm) or norm == 0:
            raise ValueError("Некорректный вектор")
        result.append((vector / norm).tolist())
        offset += count
    return result, total_tokens


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def log_message(self, format, *args):
        # Тексты запросов и заголовки авторизации не записываются в логи.
        pass

    def respond(self, status, data):
        encoded = json.dumps(data, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self):
        if self.path == "/health":
            self.respond(200, {"status": "ready", "model": MODEL})
        else:
            self.respond(404, {"error": {"message": "Unknown route"}})

    def do_POST(self):
        if self.path != "/v1/embeddings":
            self.respond(404, {"error": {"message": "Unknown route"}})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 65536:
                raise ValueError("Некорректный размер запроса")
            request = json.loads(self.rfile.read(length))
            if not isinstance(request, dict) or request.get("model") != MODEL:
                raise ValueError("Неизвестная модель")
            texts = request.get("input")
            if isinstance(texts, str):
                texts = [texts]
            if not isinstance(texts, list) or not 1 <= len(texts) <= 64 or not all(
                isinstance(text, str) and text.strip() and len(text) <= 8000 for text in texts
            ):
                raise ValueError("Ожидается от 1 до 64 непустых строк до 8000 символов")
            if request.get("encoding_format", "float") != "float":
                raise ValueError("Поддерживается формат float")
        except (ValueError, TypeError, UnicodeError):
            self.respond(400, {"error": {"message": "Invalid embedding request"}})
            return
        try:
            vectors, tokens = embed(texts)
            self.respond(200, {
                "object": "list", "model": MODEL,
                "data": [
                    {"object": "embedding", "index": index, "embedding": vector}
                    for index, vector in enumerate(vectors)
                ],
                "usage": {"prompt_tokens": tokens, "total_tokens": tokens},
            })
        except Exception:
            self.respond(500, {"error": {"message": "Local embedding inference failed"}})


if __name__ == "__main__":
    print("Local embeddings ready: " + MODEL, flush=True)
    HTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
