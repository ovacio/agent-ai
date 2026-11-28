// Отправка сообщений нейросети через шлюз LiteLLM.

import { config } from "./config.ts";

// Одно сообщение в диалоге: кто сказал (role) и что (content).
// role бывает: "system" (инструкция), "user" (вы), "assistant" (модель), "tool" (результат инструмента).
export type Message = {
  role: string;
  content: string | null;
  tool_calls?: any[];     // есть, если модель просит вызвать инструменты
  tool_call_id?: string;  // есть у результатов инструментов
};

// Отправляем историю диалога и список инструментов, получаем ответ модели.
// model — какую модель из litellm_config.yaml использовать (по умолчанию основную).
export const askModel = async (messages: Message[], tools: any[], model = config.model) => {
  const response = await fetch(config.gatewayUrl + "/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + config.gatewayKey,
    },
    body: JSON.stringify({
      model: model,
      messages: messages,
      tools: tools.length > 0 ? tools : undefined, // пустой список не отправляем
    }),
  });

  // Если шлюз ответил ошибкой — показываем её текст
  if (!response.ok) {
    throw new Error("Шлюз ответил " + response.status + ": " + (await response.text()));
  }

  const data = await response.json();

  return {
    message: data.choices[0].message as Message, // ответ модели
    tokens: data.usage?.total_tokens ?? 0,             // сколько токенов потрачено всего
    promptTokens: data.usage?.prompt_tokens ?? 0,      // сколько заняла отправленная история
  };
};
