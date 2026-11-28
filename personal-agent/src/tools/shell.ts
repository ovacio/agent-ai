// Инструмент: выполнить команду в терминале.

import { config } from "../config.ts";
import { safePath, shorten, type Tool } from "./types.ts";

// Какой терминал использовать — зависит от системы
const isWindows = process.platform === "win32";
const isMac = process.platform === "darwin";

export const shellName = isWindows ? "PowerShell 7" : isMac ? "zsh" : "bash";

// Собираем команду, чтобы открыть файл или ссылку программой по умолчанию
const buildOpenCommand = (target: string): string[] => {
  if (isWindows) return ["cmd", "/c", "start", "", target];
  if (isMac) return ["open", target];
  return ["xdg-open", target];
};

export const openTool: Tool = {
  name: "open",
  description:
    "Открыть файл или ссылку в программе по умолчанию (браузер, блокнот, просмотрщик картинок).",
  parameters: {
    type: "object",
    properties: {
      target: {
        type: "string",
        description: "Путь к файлу в рабочей папке или ссылка http(s)",
      },
    },
    required: ["target"],
  },

  run: async ({ target }) => {
    // Ссылку оставляем как есть, файл превращаем в полный путь внутри рабочей папки
    const isLink =
      target.startsWith("http://") || target.startsWith("https://");
    const what = isLink ? target : safePath(target);

    // Запускаем и не ждём — программа откроется и будет работать сама по себе
    Bun.spawn(buildOpenCommand(what));
    return "Открыто: " + target;
  },
};
