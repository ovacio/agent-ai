// Все обращения ядра к моделям проходят через LiteLLM Proxy.
import { config } from "./config.ts";

type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

export type Message = {
  role: string;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
};

function gatewayEndpoint(path: string): URL {
  let url: URL;
  try {
    url = new URL(config.gatewayUrl);
  } catch {
    throw new Error("Укажите корректный HTTP(S)-адрес LiteLLM в GATEWAY_URL.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("GATEWAY_URL должен быть HTTP(S)-адресом LiteLLM без ключа, параметров и фрагмента.");
  }
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1/" + path;
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("GATEWAY_URL должен указывать на локальный шлюз. Прямые вызовы внешних API запрещены.");
  }
  return url;
}

function httpError(status: number, body: string): Error {
  const prefix = "Шлюз LiteLLM (HTTP " + status + "). ";
  let detail = "Проверьте параметры запроса и журнал шлюза.";
  if (status === 402 || /budget.{0,40}exceed|insufficient_quota/i.test(body)) detail = "Исчерпан бюджет или квота.";
  else if (status === 401 || status === 403) detail = "Проверьте виртуальный ключ агента и доступ к модели.";
  else if (status === 404) detail = "Маршрут или модель недоступны. Проверьте конфигурацию шлюза.";
  else if (status === 408 || status === 504) detail = "Истекло время ожидания ответа модели.";
  else if (status === 429) detail = "Достигнут лимит токенов, запросов или одновременных вызовов.";
  else if (/properties\.[A-Za-z0-9_.]+\.type.{0,100}wrong type/i.test(body)) detail = "Модель отклонила описание параметров инструмента. Проверьте совместимость схемы с провайдером; пересоздание ключа не поможет.";
  else if (status >= 500) detail = "Шлюз или сервис модели временно недоступен.";
  return new Error(prefix + detail);
}

async function gatewayRequest(path: string, body?: object) {
  const url = gatewayEndpoint(path);
  if (!config.gatewayKey || config.gatewayKey === process.env.LITELLM_MASTER_KEY) {
    throw new Error("Задайте отдельный виртуальный ключ агента в GATEWAY_KEY.");
  }
  if (!Number.isSafeInteger(config.gatewayTimeoutMs) || config.gatewayTimeoutMs < 1 || config.gatewayTimeoutMs > 2147483647) {
    throw new Error("GATEWAY_TIMEOUT_MS должен быть положительным целым числом до 2147483647.");
  }
  const signal = AbortSignal.timeout(config.gatewayTimeoutMs);
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + config.gatewayKey },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      proxy: false, // Локальный шлюз не должен уходить через HTTP_PROXY из окружения.
      signal,
    });
    text = await response.text();
  } catch {
    if (signal.aborted) throw new Error("Истекло время ожидания шлюза LiteLLM (" + config.gatewayTimeoutMs + " мс).");
    throw new Error("Шлюз LiteLLM недоступен. Проверьте GATEWAY_URL и запущен ли сервис.");
  }
  if (!response.ok) throw httpError(response.status, text);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Шлюз LiteLLM вернул некорректный JSON.");
  }
}

function isToolCall(call: any): call is ToolCall {
  return call?.type === "function" && typeof call.id === "string" &&
    typeof call.function?.name === "string" && typeof call.function.arguments === "string";
}

function totalTokens(data: any): number {
  const tokens = data?.usage?.total_tokens;
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error("В ответе LiteLLM нет корректного usage.total_tokens.");
  return tokens;
}

export const askModel = async (messages: Message[], tools: any[], model = config.model) => {
  const data = await gatewayRequest("chat/completions", { model, messages, tools: tools.length ? tools : undefined });
  const message = data?.choices?.[0]?.message;
  if (message?.role !== "assistant" ||
      (message.tool_calls != null && !(Array.isArray(message.tool_calls) && message.tool_calls.every(isToolCall))) ||
      (typeof message.content !== "string" && !(message.content == null && message.tool_calls?.length))) {
    throw new Error("Шлюз LiteLLM вернул некорректное сообщение ассистента.");
  }
  return { message: message as Message, tokens: totalTokens(data), promptTokens: data.usage?.prompt_tokens ?? 0 };
};

// Единый путь для векторной памяти. Внешний API/ключ провайдера
// вызывающий код не получает; никаких прямых запросов при отказе шлюза.
export const embedTexts = async (input: readonly string[], model = config.embeddingModel) => {
  if (!Array.isArray(input) || !input.length || input.length > 64 ||
      !input.every((text) => typeof text === "string" && text.trim().length > 0) ||
      Buffer.byteLength(JSON.stringify(input)) > 65536) throw new Error("Некорректный пакет текстов для эмбеддингов.");
  const data = await gatewayRequest("embeddings", { model, input });
  if (!Array.isArray(data?.data) || data.data.length !== input.length) throw new Error("Шлюз LiteLLM вернул некорректные эмбеддинги.");
  const vectors: number[][] = new Array(input.length);
  for (const item of data.data) {
    if (!Number.isSafeInteger(item?.index) || item.index < 0 || item.index >= input.length || vectors[item.index] ||
        !Array.isArray(item.embedding) || !item.embedding.length || item.embedding.length > 65536 ||
        !item.embedding.every((number: unknown) => typeof number === "number" && Number.isFinite(number))) {
      throw new Error("Шлюз LiteLLM вернул некорректные эмбеддинги.");
    }
    vectors[item.index] = item.embedding;
  }
  if (!vectors.every((vector) => vector.length === vectors[0].length)) throw new Error("Размеры эмбеддингов не совпадают.");
  return { vectors, tokens: totalTokens(data) };
};

// Проверяет доступ тем же ключом, что использует агент; не вызывает модель.
export const listGatewayModels = async (): Promise<string[]> => {
  const response = await gatewayRequest("models");
  if (!Array.isArray(response?.data) || !response.data.every((item: any) => typeof item?.id === "string")) {
    throw new Error("Некорректный список моделей шлюза.");
  }
  return response.data.map((item: { id: string }) => item.id);
};
