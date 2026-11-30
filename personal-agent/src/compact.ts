// Сжатие истории диалога (compaction).
//
// Когда история становится слишком большой, старые сообщения заменяются
// кратким пересказом, а последние сообщения остаются как есть:
//
//   было:  [инструкция] [старые сообщения ...] [последние сообщения]
//   стало: [инструкция + пересказ старых]      [последние сообщения]

import { askModel, type Message } from "./llm.ts";
import { config } from "./config.ts";

// По этой строке пересказ отделяется от исходной инструкции
const SUMMARY_TITLE = "\n\nКраткое содержание предыдущего разговора:\n";

export function restoreSystemPrompt(history: Message[], systemPrompt: string): Message[] {
  const savedPrompt = history[0]?.content ?? "";
  const summaryStart = savedPrompt.indexOf(SUMMARY_TITLE);
  const summary = summaryStart < 0 ? "" : savedPrompt.slice(summaryStart);
  return [{ role: "system", content: systemPrompt + summary }, ...history.slice(1)];
}

// Превратить одно сообщение в строчку текста для пересказа
const messageToText = (message: Message): string => {
  if (message.role === "user") {
    return "Пользователь: " + message.content;
  }

  if (message.role === "assistant") {
    const calls = (message.tool_calls || [])
      .map((call) => call.function.name + " " + call.function.arguments.slice(0, 200))
      .join("; ");
    return "Ассистент: " + (message.content || "") + (calls ? " [вызвал: " + calls + "]" : "");
  }

  if (message.role === "tool") {
    // Результаты инструментов бывают огромными — для пересказа хватит начала
    return "Результат инструмента: " + (message.content || "").slice(0, 500);
  }

  return "";
};

// Сжать историю. Возвращает новую, более короткую историю.
export const compactHistory = async (
  history: Message[],
  onTokens = (tokens: number) => {},
): Promise<Message[]> => {
  // 1. Где заканчивается старая часть.
  //    Последние keepMessages сообщений не трогаем.
  let cut = history.length - config.keepMessages;

  //    Свежая часть должна начинаться с вопроса пользователя —
  //    иначе можно разорвать вызов инструмента и его результат.
  while (cut > 1 && history[cut].role !== "user") cut--;

  //    Сжимать нечего — вся история и есть «свежая часть»
  if (cut <= 1) return history;

  // 2. Делим историю на части
  const system = history[0];                 // инструкция (может уже содержать прошлый пересказ)
  const oldPart = history.slice(1, cut);     // то, что сожмём
  const recentPart = history.slice(cut);     // то, что оставим как есть

  //    Если пересказ уже был — его тоже надо учесть в новом
  const [basePrompt, previousSummary] = (system.content || "").split(SUMMARY_TITLE);

  // 3. Собираем текст для пересказа
  const text =
    (previousSummary ? "Что было раньше:\n" + previousSummary + "\n\nДальше:\n" : "") +
    oldPart.map(messageToText).join("\n");

  // 4. Просим модель пересказать (без инструментов, дешёвой моделью)
  const { message, tokens } = await askModel(
    [
      {
        role: "system",
        content:
          "Сделай краткое содержание переписки пользователя с ассистентом. " +
          "Сохрани: что просил пользователь, что уже сделано, какие файлы созданы или изменены, " +
          "важные факты и договорённости. Пиши кратко, по пунктам.",
      },
      { role: "user", content: text },
    ],
    [],
    config.compactModel,
  );

  onTokens(tokens);

  // 5. Новая история: инструкция с пересказом + свежая часть
  return [
    { role: "system", content: basePrompt + SUMMARY_TITLE + (message.content || "") },
    ...recentPart,
  ];
};
