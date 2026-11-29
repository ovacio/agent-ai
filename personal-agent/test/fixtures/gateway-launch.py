"""Проверяет production YAML с подменой только провайдера и цены в тесте."""
import os
import yaml

with open("/test/production.yaml") as file:
    config = yaml.safe_load(file)
assert {route["model_name"] for route in config["model_list"]} == {"main", "cheap", "backup", "embeddings"}
for route in config["model_list"]:
    route["litellm_params"] = {
        "model": "openai/" + route["model_name"],
        "api_key": "os.environ/TEST_PROVIDER_KEY",
        "api_base": "http://provider:8080/v1",
        # Искусственные USD/token исключительно для проверки денежного отказа.
        "input_cost_per_token": 0.00001,
        "output_cost_per_token": 0.00002,
    }
    if route["model_name"] != "embeddings":
        route["litellm_params"]["max_tokens"] = 16
config["general_settings"]["proxy_batch_write_at"] = 2
with open("/tmp/test-gateway.yaml", "w") as file:
    yaml.safe_dump(config, file)
os.execvp("litellm", ["litellm", "--config", "/tmp/test-gateway.yaml", "--port", "4000"])
