"""Подготовка фиксированной версии весов только во время сборки."""
from huggingface_hub import snapshot_download

snapshot_download(
    repo_id="Qdrant/paraphrase-multilingual-MiniLM-L12-v2-onnx-Q",
    revision="faf4aa4225822f3bc6376869cb1164e8e3feedd0",
    allow_patterns=[
        "model_optimized.onnx", "config.json", "tokenizer.json",
        "tokenizer_config.json", "special_tokens_map.json",
    ],
    local_dir="/models",
)
