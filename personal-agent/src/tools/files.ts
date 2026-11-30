import { sandbox } from "../sandbox/index.ts";
import { requireApproval } from "../security.ts";
import { safePath, type Tool } from "./types.ts";

export const readFileTool: Tool = {
  name: "read_file",
  description: "Прочитать файл внутри рабочей папки песочницы. Строки с номерами.",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  run: async ({ path }) => sandbox.execute("read_file", { path: safePath(path) }),
};

export const writeFileTool: Tool = {
  name: "write_file",
  description: "Создать или перезаписать файл в песочнице. Требует подтверждения пользователя.",
  parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
  run: async ({ path, content }) => {
    const args = { path: safePath(path), content };
    if (typeof content !== "string") throw new Error("content должен быть строкой");
    await requireApproval("Запись файла", args);
    return sandbox.execute("write_file", args);
  },
};

export const editFileTool: Tool = {
  name: "edit_file",
  description: "Заменить единственное вхождение текста в файле песочницы. old_text должен быть уникальным фрагментом, при необходимости с соседними строками и заголовком. Требует подтверждения пользователя.",
  parameters: { type: "object", properties: { path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } }, required: ["path", "old_text", "new_text"] },
  run: async ({ path, old_text, new_text }) => {
    const args = { path: safePath(path), old_text, new_text };
    if (typeof old_text !== "string" || !old_text || typeof new_text !== "string") throw new Error("Некорректный текст замены");
    await requireApproval("Изменение файла", args);
    return sandbox.execute("edit_file", args);
  },
};

export const listDirTool: Tool = {
  name: "list_dir",
  description: "Показать дерево рабочей папки песочницы. Символические ссылки не обходятся.",
  parameters: { type: "object", properties: { path: { type: "string" } } },
  run: async ({ path = "." }) => sandbox.execute("list_dir", { path: safePath(path) }),
};
