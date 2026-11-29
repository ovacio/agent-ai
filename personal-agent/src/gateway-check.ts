import { listGatewayModels } from "./llm.ts";
import { config } from "./config.ts";

try {
  const available = await listGatewayModels();
  const required = new Set([config.model, config.compactModel, "backup", config.embeddingModel]);
  for (const model of required) {
    if (!available.includes(model)) throw new Error("Ключу агента недоступен маршрут: " + model + ". Проверьте список моделей виртуального ключа в LiteLLM.");
  }
  console.log("✓ Шлюз доступен; ключ агента принят.");
  console.log("✓ Доступны маршруты: " + [...required].join(", "));
  console.log("Модели не вызывались; токены не расходованы.");
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
