import { sandbox } from "../sandbox/index.ts";
import { requireApproval } from "../security.ts";
import type { Tool } from "./types.ts";

export const shellName = "/bin/sh (Linux, одноразовый контейнер в ВМ)";

export const runCommandTool: Tool = {
  name: "run_command",
  description: "Выполнить команду /bin/sh в одноразовой песочнице без сети. Рабочая папка /workspace. Всегда требуется подтверждение пользователя.",
  parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  run: async ({ command }) => {
    if (typeof command !== "string" || !command || Buffer.byteLength(command) > 8000 || command.includes("\0")) throw new Error("Некорректная команда");
    await requireApproval("Shell-команда", { command });
    return sandbox.execute("run_command", { command });
  },
};

// Запуск браузера на хосте дал бы агенту сеть и доступ к сессии пользователя.
export const openTool: Tool = {
  name: "open",
  description: "Открытие программ на хосте запрещено политикой песочницы.",
  parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
  run: async () => { throw new Error("Запуск внешних программ и браузера на хосте запрещён."); },
};
