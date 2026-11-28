// Подключение к MCP-серверам.
//
// Скачайте папку MCP-сервера (например, с GitHub) и положите её в папку mcp:
//   mcp/
//     everything/   ← сервер на JavaScript/TypeScript (есть package.json)
//     time/         ← сервер на Python (есть pyproject.toml)
//
// При запуске агент заходит в каждую папку, сам понимает, как её запустить,
// подключается к серверу и добавляет его инструменты к своим.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Tool } from "./types.ts";

// Папка с настройками серверов — рядом с package.json
const mcpFolder = join(process.cwd(), "mcp");

// Здесь запоминаем запущенные серверы, чтобы закрыть их при выходе
const runningServers: { stop: () => void }[] = [];

// ---------------------------------------------------------------
// 1. Запустить программу-сервер и научиться с ней переписываться
// ---------------------------------------------------------------
const startServer = (command: string, args: string[]) => {
  // Запускаем программу. На Windows команды вроде bunx и uvx запускаются только через оболочку.
  // Сам Bun (process.execPath) запускаем напрямую — так пути с пробелами не ломаются.
  const useShell = process.platform === "win32" && command !== process.execPath;
  const program = spawn(command, args, { shell: useShell });

  // Запоминаем, что сервер пишет в поток ошибок, — пригодится, если он упадёт
  let errors = "";
  program.stderr.on("data", (chunk) => (errors = (errors + chunk).slice(-500)));

  // Ответы сервера читаем строчка за строчкой
  const answers = createInterface({ input: program.stdout })[Symbol.asyncIterator]();

  let lastId = 0; // номер последнего вопроса

  // Задать вопрос и дождаться ответа на него
  const ask = async (method: string, params: object = {}) => {
    lastId++;
    const question = { jsonrpc: "2.0", id: lastId, method, params };
    program.stdin.write(JSON.stringify(question) + "\n");

    // Читаем строки, пока не придёт ответ с нашим номером
    while (true) {
      const next = await answers.next();
      if (next.done) throw new Error("сервер закрылся. " + errors.trim().split("\n").slice(-3).join(" "));

      let answer;
      try {
        answer = JSON.parse(next.value);
      } catch {
        continue; // не JSON (например, лог сервера) — пропускаем
      }

      if (answer.id === lastId) {
        if (answer.error) throw new Error(answer.error.message);
        return answer.result;
      }
    }
  };

  // Сообщить что-то серверу без ответа
  const tell = (method: string) => {
    program.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  };

  // Закрыть сервер
  const stop = () => program.kill();

  return { ask, tell, stop };
};

// ---------------------------------------------------------------
// 2. Достать текст из ответа сервера
// ---------------------------------------------------------------
// Ответ на вызов инструмента выглядит так:
//   { content: [ { type: "text", text: "..." }, ... ], isError: false }
const getText = (answer: any): string => {
  const parts = answer.content || [];
  const texts = parts.filter((part: any) => part.type === "text").map((part: any) => part.text);
  return texts.join("\n") || "(пустой ответ)";
};

// ---------------------------------------------------------------
// 3. Подключить один сервер и вернуть его инструменты
// ---------------------------------------------------------------
export const connectServer = async (name: string, command: string, args: string[]): Promise<Tool[]> => {
  const server = startServer(command, args);
  runningServers.push(server);

  // Здороваемся
  await server.ask("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "personal-agent", version: "1.0" },
  });

  // Говорим, что готовы работать
  server.tell("notifications/initialized");

  // Спрашиваем, какие у него инструменты
  const { tools } = await server.ask("tools/list");

  // Превращаем каждый в наш Tool
  return tools.map((mcpTool: any): Tool => ({
    name: name + "__" + mcpTool.name, // например "time__get_current_time"
    description: mcpTool.description || "",
    parameters: mcpTool.inputSchema,

    run: async (args) => {
      const answer = await server.ask("tools/call", { name: mcpTool.name, arguments: args });
      const text = getText(answer);
      if (answer.isError) throw new Error(text);
      return text;
    },
  }));
};

// ---------------------------------------------------------------
// 4. Понять, как запустить сервер на JavaScript/TypeScript
// ---------------------------------------------------------------
const howToRunJs = (folder: string) => {
  // Если зависимости ещё не установлены — ставим один раз
  if (!existsSync(join(folder, "node_modules"))) {
    Bun.spawnSync([process.execPath, "install"], { cwd: folder });
  }

  const info = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));

  // Какой файл запускать. Сначала смотрим, что написано в package.json (поле bin или main)
  const bin = typeof info.bin === "string" ? info.bin : Object.values(info.bin || {})[0];
  const written = (bin || info.main || "") as string;

  // В скачанном с GitHub коде часто нет собранной папки dist —
  // тогда запускаем исходник .ts напрямую (Bun это умеет)
  const candidates = [
    written,
    written.replace(/^(dist|build)\//, "src/").replace(/\.js$/, ".ts"),
    written.replace(/^(dist|build)\//, "").replace(/\.js$/, ".ts"),
    "src/index.ts",
    "index.ts",
    "index.js",
  ];
  const file = candidates.find((name) => name && existsSync(join(folder, name)));
  if (!file) throw new Error("не нашёл, какой файл запускать");

  return { command: process.execPath, args: [join(folder, file)] }; // запуск через Bun
};

// ---------------------------------------------------------------
// 5. Понять, как запустить сервер на Python
// ---------------------------------------------------------------
const howToRunPython = (folder: string) => {
  const text = readFileSync(join(folder, "pyproject.toml"), "utf8");

  // В pyproject.toml в разделе [project.scripts] записано имя команды сервера
  const scripts = text.split("[project.scripts]")[1] || "";
  const scriptName = scripts.match(/^\s*([\w.-]+)\s*=/m)?.[1];
  if (!scriptName) throw new Error("в pyproject.toml нет раздела [project.scripts]");

  // uv сам поставит зависимости и запустит команду
  return { command: "uv", args: ["run", "--directory", folder, scriptName] };
};

// ---------------------------------------------------------------
// 6. Подключить все серверы из папки mcp
// ---------------------------------------------------------------
export const connectAllMcp = async (log = (text: string) => console.log(text)): Promise<Tool[]> => {
  const allTools: Tool[] = [];

  if (!existsSync(mcpFolder)) return allTools; // папки нет — серверов нет

  // Каждая папка внутри mcp — это один сервер
  const folders = readdirSync(mcpFolder, { withFileTypes: true }).filter((item) => item.isDirectory());

  for (const item of folders) {
    const name = item.name.replace(/[^a-zA-Z0-9_-]/g, "_"); // имя папки = имя сервера
    const folder = join(mcpFolder, item.name);

    try {
      let howToRun;
      if (existsSync(join(folder, "package.json"))) howToRun = howToRunJs(folder);
      else if (existsSync(join(folder, "pyproject.toml"))) howToRun = howToRunPython(folder);
      else throw new Error("нет ни package.json, ни pyproject.toml");

      const tools = await connectServer(name, howToRun.command, howToRun.args);
      allTools.push(...tools);
      log("MCP: " + name + " подключён (" + tools.length + " инстр.)");
    } catch (error) {
      log("MCP: " + name + " не подключился — " + (error as Error).message);
    }
  }

  return allTools;
};

// ---------------------------------------------------------------
// 7. Закрыть все серверы (вызвать при выходе)
// ---------------------------------------------------------------
export const stopAllMcp = () => {
  for (const server of runningServers) server.stop();
};
