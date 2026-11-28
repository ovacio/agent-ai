// Инструменты для работы с файлами.

import { readdir, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { safePath, shorten, type Tool } from "./types.ts";

// ---------- Прочитать файл ----------
export const readFileTool: Tool = {
  name: "read_file",
  description: "Прочитать файл. Каждая строка будет с номером.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Путь к файлу внутри рабочей папки",
      },
    },
    required: ["path"],
  },

  run: async ({ path }) => {
    const text = await Bun.file(safePath(path)).text();
    return shorten(text);
  },
};

// ---------- Записать файл ----------
export const writeFileTool: Tool = {
  name: "write_file",
  description: "Создать новый файл или полностью заменить содержимое старого.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Путь к файлу" },
      content: { type: "string", description: "Что записать в файл" },
    },
    required: ["path", "content"],
  },

  run: async ({ path, content }) => {
    const fullPath = safePath(path);
    await mkdir(dirname(fullPath), { recursive: true }); // создаём папки, если их нет
    await Bun.write(fullPath, content);
    return "Файл записан: " + path;
  },
};

// ---------- Исправить кусок файла ----------
export const editFileTool: Tool = {
  name: "edit_file",
  description:
    "Заменить в файле один кусок текста на другой. Старый кусок должен встречаться в файле ровно один раз.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Путь к файлу" },
      old_text: { type: "string", description: "Какой текст заменить" },
      new_text: { type: "string", description: "На что заменить" },
    },
    required: ["path", "old_text", "new_text"],
  },

  run: async ({ path, old_text, new_text }) => {
    const fullPath = safePath(path);
    const text = await Bun.file(fullPath).text();

    // Считаем, сколько раз старый текст встречается в файле
    const count = text.split(old_text).length - 1;
    if (count === 0) throw new Error("Такой текст в файле не найден");
    if (count > 1)
      throw new Error("Текст встречается " + count + " раз, нужно уточнить");

    await Bun.write(
      fullPath,
      text.replace(old_text, () => new_text),
    );
    return "Файл изменён: " + path;
  },
};

// ---------- Показать дерево папок ----------
const SKIP = ["node_modules", ".git"]; // эти папки не показываем — там тысячи файлов

export const listDirTool: Tool = {
  name: "list_dir",
  description: "Показать файлы и папки в виде дерева.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Какую папку показать (по умолчанию — рабочую)",
      },
    },
  },

  run: async ({ path = "." }) => {
    const lines: string[] = [];

    // Функция заходит в папку, записывает её содержимое и заходит во вложенные папки
    const showFolder = async (
      folder: string,
      indent: string,
      depth: number,
    ) => {
      const items = await readdir(folder, { withFileTypes: true });

      for (const item of items) {
        if (SKIP.includes(item.name)) continue;

        if (item.isDirectory()) {
          lines.push(indent + item.name + "/");
          if (depth < 3)
            await showFolder(join(folder, item.name), indent + "  ", depth + 1);
        } else {
          lines.push(indent + item.name);
        }
      }
    };

    await showFolder(safePath(path), "", 1);
    return shorten(lines.join("\n") || "(папка пустая)");
  },
};
