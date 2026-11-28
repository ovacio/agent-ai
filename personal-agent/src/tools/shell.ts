// Инструменты для работы с ОС: команды в терминале и открытие файлов/ссылок.

import { config } from "../config.ts";
import { safePath, shorten, type Tool } from "./types.ts";

// Какой терминал использовать — зависит от системы
const isWindows = process.platform === "win32";
const isMac = process.platform === "darwin";

export const shellName = isWindows ? "PowerShell 7" : isMac ? "zsh" : "bash";

// ---------- Выполнить команду в терминале ----------

// Собираем команду для запуска, например: ["pwsh", "-NoProfile", "-Command", "Get-Date"]
const buildCommand = (command: string): string[] => {
  if (isWindows) return ["pwsh", "-NoProfile", "-Command", command];
  if (isMac) return ["zsh", "-c", command];
  return ["bash", "-c", command];
};

export const runCommandTool: Tool = {
  name: "run_command",
  description: "Выполнить команду в терминале " + shellName + ". Команда выполняется в рабочей папке.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Команда, которую нужно выполнить" },
    },
    required: ["command"],
  },

  run: async ({ command }) => {
    // Запускаем терминал с командой. Если она работает дольше минуты — останавливаем.
    const program = Bun.spawn(buildCommand(command), {
      cwd: config.workspace,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });

    // Ждём, пока команда закончится, и забираем всё, что она напечатала
    const output = await new Response(program.stdout).text();
    const errors = await new Response(program.stderr).text();
    const exitCode = await program.exited;

    // 0 — всё хорошо, другое число — была ошибка
    const result = (output + errors).trim() || "(команда ничего не вывела)";
    return shorten(result + "\nКод завершения: " + exitCode);
  },
};

// ---------- Открыть файл или ссылку ----------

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