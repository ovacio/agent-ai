// Проверка агента без настоящей нейросети.
// Поднимаем фальшивый шлюз: на первый запрос он просит вызвать инструменты,
// на второй — отвечает "Готово". Потом проверяем, что инструменты сработали.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Как модель просит вызвать инструмент
const call = (id: string, name: string, args: object) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

let requestCount = 0;

// Фальшивый шлюз
const server = Bun.serve({
  port: 0, // любой свободный порт
  fetch: async (request) => {
    const body = await request.json();
    const lastMessage = body.messages.at(-1);
    requestCount++;

    const message =
      lastMessage.role === "user"
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              call("1", "write_file", { path: "notes/hello.txt", content: "привет\nмир\n" }),
              call("2", "edit_file", { path: "notes/hello.txt", old_text: "мир", new_text: "агент" }),
              call("3", "read_file", { path: "notes/hello.txt" }),
              call("4", "list_dir", {}),
              call("5", "run_command", { command: "echo from-shell" }),
              call("6", "read_file", { path: "../../etc/passwd" }),
            ],
          }
        : { role: "assistant", content: "Готово" };

    return Response.json({ choices: [{ message }], usage: { total_tokens: 15 } });
  },
});

// Настраиваем агента на фальшивый шлюз и временную папку
process.env.GATEWAY_URL = "http://localhost:" + server.port;
process.env.GATEWAY_KEY = crypto.randomUUID();
process.env.WORKSPACE = mkdtempSync(join(tmpdir(), "agent-"));

const { createAgent } = await import("../src/agent.ts");
const { tools } = await import("../src/tools/index.ts");

const agent = createAgent(tools, "test");
const answer = await agent.ask("сделай заметку");
server.stop();

// Результаты инструментов лежат в истории с ролью "tool"
const results = agent.getHistory().filter((m) => m.role === "tool").map((m) => m.content || "");

// Проверки
const check = (ok: boolean, what: string) => {
  console.log((ok ? "✓ " : "✗ ") + what);
  if (!ok) process.exitCode = 1;
};

check(answer === "Готово", "агент вернул финальный ответ");
check(requestCount === 2, "модель вызвана два раза");
check(results.length === 6, "все 6 инструментов дали результат");
check(results[0].startsWith("Файл записан"), "write_file создал файл");
check(results[1].startsWith("Файл изменён"), "edit_file поменял текст");
check(results[2].includes("1\tпривет") && results[2].includes("2\tагент"), "read_file прочитал с номерами строк");
check(results[3].includes("notes/") && results[3].includes("  hello.txt"), "list_dir показал дерево");
check(results[4].includes("from-shell") && results[4].includes("Код завершения: 0"), "run_command выполнил команду");
check(results[5].startsWith("Ошибка") , "выйти за рабочую папку нельзя");
