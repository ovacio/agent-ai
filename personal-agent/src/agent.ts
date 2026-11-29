// Мозг агента — главный цикл.
//
// 1. Отправляем модели историю диалога и список инструментов.
// 2. Если модель просит инструмент — выполняем его, добавляем результат в историю, идём на шаг 1.
// 3. Если модель просто ответила текстом — это финальный ответ.

import { askModel, type Message } from "./llm.ts";
import { type Tool } from "./tools/types.ts";
import { config } from "./config.ts";
import { compactHistory } from "./compact.ts";
import { sandbox } from "./sandbox/index.ts";
import { SandboxFatalError } from "./security.ts";

const limitMessage = (tokensUsed: number) =>
  "Лимит токенов на этот чат исчерпан (" + tokensUsed + "). Напишите /reset.";

// Переводим наши инструменты в формат, который понимает модель
const describeTools = (tools: Tool[]) =>
  tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));

// Выполнить инструмент по имени. Если что-то сломалось — возвращаем текст ошибки,
// модель его прочитает и попробует по-другому.
const runTool = async (
  tools: Tool[],
  name: string,
  argsText: string,
): Promise<string> => {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return "Ошибка: нет инструмента " + name;

  try {
    const args = JSON.parse(argsText || "{}"); // модель присылает аргументы строкой JSON
    return await tool.run(args);
  } catch (error) {
    if (error instanceof SandboxFatalError) throw error;
    return "Ошибка: " + (error as Error).message;
  }
};

// Создать агента. Возвращает функции ask (задать вопрос) и reset (начать заново).
// log — куда писать, что агент делает (CLI показывает это серым цветом).
export const createAgent = (
  tools: Tool[],
  systemPrompt: string,
  log = (text: string) => {},
  ensureExecutionReady: () => Promise<unknown> = () => sandbox.assertReady(),
) => {
  let history: Message[] = [];
  let tokensUsed = 0;
  let stopped: SandboxFatalError | undefined;

  const verifySandbox = async () => {
    if (stopped) throw stopped;
    try {
      await ensureExecutionReady();
      // Каждое MCP-соединение проверяется один раз, включая pinned image ID.
      for (const check of new Set(tools.map((tool) => tool.ensureReady).filter(Boolean))) await check!();
    }
    catch (error) {
      if (error instanceof SandboxFatalError) stopped = error;
      throw error;
    }
  };

  const compact = async () => {
    await verifySandbox();
    const before = history.length;
    history = await compactHistory(history);
    log("история сжата: " + before + " → " + history.length);
  };

  const reset = () => {
    history = [{ role: "system", content: systemPrompt }];
    tokensUsed = 0;
  };

  const ask = async (question: string): Promise<string> => {
    await verifySandbox();
    if (tokensUsed > config.maxTokensUsed) {
      return limitMessage(tokensUsed);
    }

    history.push({ role: "user", content: question });

    for (let step = 1; step <= config.maxSteps; step++) {
      if (step > 1) await verifySandbox();
      const { message, tokens, promptTokens } = await askModel(
        history,
        describeTools(tools),
      );
      history.push(message);
  
      if (promptTokens > config.contextLimit) {
        await compact();
      }

      tokensUsed += tokens;
      log("токены: " + tokens);

      // Модель не просит инструменты — значит, это ответ
      if (!message.tool_calls || message.tool_calls.length === 0) {
        return message.content || "";
      }

      // Модель просит инструменты — выполняем по очереди
      for (const call of message.tool_calls) {
        log("⚙ " + call.function.name + " " + call.function.arguments);
        let result: string;
        try {
          result = await runTool(tools, call.function.name, call.function.arguments);
        } catch (error) {
          if (error instanceof SandboxFatalError) stopped = error;
          throw error;
        }
        if (result.startsWith("Ошибка")) log("✗ " + result);

        // Результат обязательно подписываем id вызова, чтобы модель поняла, к чему он
        history.push({ role: "tool", tool_call_id: call.id, content: result });
      }
    }

    return "Остановился: слишком много шагов подряд или закончился контекст чата.";
  };

  reset();
  return { ask, reset, compact, getHistory: () => history };
};
