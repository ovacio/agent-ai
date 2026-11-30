// Проверяем память через штатный цикл агента, SQLite и HTTP-клиент шлюза.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { Message } from "../src/llm.ts";

const directory = mkdtempSync(join(tmpdir(), "personal-agent-memory-test-"));
let embeddingFailure = false;
let dimension = 3;
let embeddingRequests = 0;
let chatRequests = 0;
let reply: Message = { role: "assistant", content: "Запомнил." };
let promptTokens = 10;
let failChat = false;
const chatBodies: { messages: Message[]; model: string }[] = [];
const vector = (text: string) => {
  const values = /Томск|город|Сибири/i.test(text) ? [1, 0, 0] :
    /чай|напиток/i.test(text) ? [0, 1, 0] : [0, 0, 1];
  return [...values, 0].slice(0, dimension);
};
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const body = await request.json();
    if (new URL(request.url).pathname.endsWith("/embeddings")) {
      embeddingRequests++;
      if (embeddingFailure) return new Response("unavailable", { status: 503 });
      return Response.json({
        data: body.input.map((text: string, index: number) => ({ index, embedding: vector(text) })),
        usage: { total_tokens: 4 },
      });
    }
    chatRequests++;
    chatBodies.push(body);
    if (failChat) return new Response("unavailable", { status: 503 });
    const message = body.model === "cheap" ? { role: "assistant", content: "Сохранённый пересказ." } : reply;
    return Response.json({ choices: [{ message }], usage: { total_tokens: 10, prompt_tokens: promptTokens } });
  },
});
process.env.GATEWAY_URL = String(server.url);
process.env.GATEWAY_KEY = crypto.randomUUID();
const { createAgent } = await import("../src/agent.ts");
const { openMemory } = await import("../src/memory.ts");
const { config } = await import("../src/config.ts");
const ready = async () => {};
const path = join(directory, "dialogue.sqlite");
let memory = openMemory(path);
const opened = [memory];
const reopen = (file = path) => {
  const store = openMemory(file);
  opened.push(store);
  return store;
};

try {
  let agent = createAgent([], "old prompt", () => {}, ready, memory);
  await agent.ask("Я живу в Томске.");
  assert.equal(embeddingRequests, 0, "Пустой архив не требует эмбеддингов");
  const savedHistory = agent.getHistory();
  memory.close();
  memory = reopen();
  agent = createAgent([], "new prompt", () => {}, ready, memory);
  assert.deepEqual(agent.getHistory().slice(1), savedHistory.slice(1));
  assert.equal(agent.getHistory()[0].content, "new prompt");
  assert.equal(memory.state?.tokensUsed, 10);
  await agent.ask("Любимый напиток — чай.");
  assert.equal(embeddingRequests, 0, "Ходы, уже находящиеся в контексте, повторно не извлекаются");

  agent.reset();
  assert.equal(memory.state?.tokensUsed, 0);
  const beforeVector = embeddingRequests;
  await agent.ask("В каком городе я живу?");
  assert.ok(embeddingRequests > beforeVector);
  const recalledPrompt = chatBodies.at(-1)!.messages.at(-1)!.content!;
  assert.ok(recalledPrompt.includes("Томске"), "Семантический поиск с другим словарём подставляет факт");
  assert.equal(agent.getHistory().at(-2)?.content, "В каком городе я живу?");
  assert.ok(!JSON.stringify(memory.state).includes("архивные_выдержки"), "Найденные записи не размножаются в истории");

  // Хвост длинного сообщения должен пережить reset и отказ эмбеддингов.
  reply = { role: "assistant", content: "Принято." };
  await agent.ask("длинная запись ".repeat(300) + " Код заказа УНИКАЛЬНЫЙ987.");
  agent.reset();
  embeddingFailure = true;
  const warnings: string[] = [];
  agent = createAgent([], "current", (text) => warnings.push(text), ready, memory);
  await agent.ask("УНИКАЛЬНЫЙ987");
  assert.ok(chatBodies.at(-1)!.messages.at(-1)!.content!.includes("Код заказа"));
  assert.ok(warnings.some((text) => text.includes("поиск по словам")));
  embeddingFailure = false;

  // После сжатия доступен и пересказ, и архив исходных сообщений.
  const compactMemory = reopen(join(directory, "compact.sqlite"));
  let compactAgent = createAgent([], "system", () => {}, ready, compactMemory);
  await compactAgent.ask("Мой город — Томск.");
  await compactAgent.ask("Люблю чай.");
  config.keepMessages = 2;
  await compactAgent.compact();
  assert.equal(compactAgent.getHistory().filter((message) => message.role === "user").length, 1);
  assert.equal(compactMemory.state?.tokensUsed, 30, "Учитываются токены сжатия");
  const restartMemory = reopen(join(directory, "compact.sqlite"));
  compactAgent = createAgent([], "updated system", () => {}, ready, restartMemory);
  assert.ok(compactAgent.getHistory()[0].content!.startsWith("updated system"));
  assert.ok(compactAgent.getHistory()[0].content!.includes("Сохранённый пересказ"));
  await compactAgent.ask("В каком городе я живу?");
  assert.ok(chatBodies.at(-1)!.messages.at(-1)!.content!.includes("Томск"));

  // Автоматическое сжатие сохраняет пары вызов/результат и полный архив хода.
  const automaticPath = join(directory, "automatic.sqlite");
  const automaticStore = reopen(automaticPath);
  const automatic = createAgent([{
    name: "lookup", description: "", parameters: {},
    run: async () => {
      reply = { role: "assistant", content: "Инструмент завершён." };
      return "Найдено.";
    },
  }], "system", () => {}, ready, automaticStore);
  await automatic.ask("Первый ход");
  await automatic.ask("Второй ход");
  reply = { role: "assistant", content: null, tool_calls: [
    { id: "lookup-1", type: "function", function: { name: "lookup", arguments: "{}" } },
  ] };
  promptTokens = config.contextLimit + 1;
  await automatic.ask("Проверь данные");
  promptTokens = 10;
  const historyAfterCompaction = automatic.getHistory();
  const toolIndex = historyAfterCompaction.findIndex((message) => message.tool_call_id === "lookup-1");
  assert.ok(toolIndex > 0);
  assert.equal(historyAfterCompaction[toolIndex - 1].tool_calls?.[0].id, "lookup-1");
  const archive = new Database(automaticPath, { readonly: true });
  const archived = archive.query<{ messages: string }, []>("SELECT messages FROM turns ORDER BY rowid DESC LIMIT 1").get()!;
  assert.ok(JSON.parse(archived.messages).some((message: Message) => message.content === "Найдено."));
  archive.close();

  // Новый процесс тоже видит сохранённую историю без обращения к модели.
  const child = Bun.spawn([process.execPath, "--no-env-file", "--eval",
    `import { openMemory } from ${JSON.stringify(join(import.meta.dir, "../src/memory.ts"))};
     const memory = openMemory(${JSON.stringify(path)});
     process.stdout.write(JSON.stringify(memory.state));
     memory.close();`],
    { stdout: "pipe", stderr: "pipe" });
  const output = await new Response(child.stdout).text();
  assert.equal(await child.exited, 0, await new Response(child.stderr).text());
  assert.deepEqual(JSON.parse(output), memory.state);

  // Вызов инструмента сохранён перед выполнением. Авария оставляет
  // неизвестный результат, который восстановление не исполняет повторно.
  const interruptedPath = join(directory, "interrupted.sqlite");
  const interruptedMemory = reopen(interruptedPath);
  let executions = 0;
  const toolCalls = ["first", "second"].map((id) => ({
    id, type: "function" as const, function: { name: "action", arguments: "{}" },
  }));
  reply = { role: "assistant", content: null, tool_calls: toolCalls };
  const interruptedAgent = createAgent([{
    name: "action", description: "", parameters: {},
    run: async () => {
      executions++;
      if (executions === 2) {
        interruptedMemory.close(); // Имитируем потерю доступа к хранилищу после действия.
      }
      return "Выполнено " + executions;
    },
  }], "system", () => {}, ready, interruptedMemory);
  await assert.rejects(interruptedAgent.ask("Выполни действия."));
  assert.equal(executions, 2);
  const recoveredMemory = reopen(interruptedPath);
  const recovered = createAgent([], "system", () => {}, ready, recoveredMemory);
  reply = { role: "assistant", content: "Продолжаем." };
  await recovered.ask("Какой результат?");
  const toolResults = recovered.getHistory().filter((message) => message.role === "tool");
  assert.deepEqual(toolResults.map((message) => message.tool_call_id), ["first", "second"]);
  assert.equal(toolResults[0].content, "Выполнено 1");
  assert.ok(toolResults[1].content!.includes("Результат неизвестен"));
  assert.equal(executions, 2);

  // Ошибка модели сохраняет вопрос, а следующий запрос получает целый диалог.
  failChat = true;
  await assert.rejects(recovered.ask("Вопрос перед сбоем."));
  failChat = false;
  await recovered.ask("Продолжи.");
  assert.ok(recovered.getHistory().some((message) => message.content === "Вопрос перед сбоем."));

  // Конкурирующий снимок не может затереть более свежий диалог.
  const stale = reopen(path);
  await agent.ask("Свежая запись");
  assert.throws(() => stale.save({ history: [{ role: "system", content: "" }], tokensUsed: 0, activeTurns: [] }),
    /другим процессом/);
  assert.deepEqual(reopen().state, memory.state);

  // Смена маршрута и размерности не смешивает несовместимые векторы.
  config.embeddingModel = "embeddings-v2";
  let recalled = await memory.recall("город", []);
  assert.ok(recalled.records.some((text) => text.includes("Томск")));
  dimension = 4;
  await memory.recall("город", []);
  recalled = await memory.recall("город", []);
  assert.ok(recalled.records.some((text) => text.includes("Томск")));
  dimension = 3;
  config.embeddingModel = "embeddings";

  // Та же размерность при смене весов не делает старые векторы совместимыми.
  const versionDb = new Database(path);
  versionDb.run("UPDATE chunks SET model = 'embeddings:legacy', vector = '[1,0,0]'");
  versionDb.close();
  const version = config.embeddingVersion;
  config.embeddingVersion = "replacement-model-v1";
  await memory.recall("город", []);
  const inspectVersion = new Database(path, { readonly: true });
  const updatedVectors = inspectVersion.query<{ count: number }, [string]>(
    "SELECT count(*) AS count FROM chunks WHERE model = ?",
  ).get("embeddings:replacement-model-v1");
  assert.ok(updatedVectors!.count > 0);
  inspectVersion.close();
  config.embeddingVersion = version;

  // Токенный лимит переживает перезапуск и сбрасывается командой reset.
  const limitedStore = reopen(join(directory, "limit.sqlite"));
  const limited = createAgent([], "system", () => {}, ready, limitedStore);
  config.maxTokensUsed = 10;
  await limited.ask("Начало");
  const count = chatRequests;
  const limitedRestart = createAgent([], "system", () => {}, ready, reopen(join(directory, "limit.sqlite")));
  assert.match(await limitedRestart.ask("Ещё"), /Лимит токенов/);
  assert.equal(chatRequests, count);
  limitedRestart.reset();
  await limitedRestart.ask("Новый диалог");
  assert.ok(chatRequests > count);
  config.maxTokensUsed = NaN;

  // В одном экземпляре параллельные ask/reset запрещены до изменения состояния.
  const pending = agent.ask("Параллельный запрос");
  await assert.rejects(agent.ask("Второй запрос"), /Дождитесь/);
  assert.throws(() => agent.reset(), /Дождитесь/);
  await pending;

  // Сбой записи архива откатывает и снимок диалога в той же транзакции.
  const atomicPath = join(directory, "atomic.sqlite");
  const atomic = reopen(atomicPath);
  const base = { history: [{ role: "system", content: "base" }], tokensUsed: 0, activeTurns: [] };
  atomic.save(base);
  const db = new Database(atomicPath);
  db.exec("CREATE TRIGGER reject_archive BEFORE INSERT ON turns BEGIN SELECT RAISE(ABORT, 'disk failure'); END;");
  assert.throws(() => atomic.save({ ...base, tokensUsed: 9 },
    { id: "failed", messages: [{ role: "user", content: "сбой" }] }));
  assert.deepEqual(reopen(atomicPath).state, base);
  db.exec("UPDATE dialogue SET state = '{}'");
  db.close();
  assert.throws(() => openMemory(atomicPath), /формат/);

  console.log("✓ Память: перезапуск, reset, гибридный поиск, длинные записи, сжатие, сбои и атомарность");
} finally {
  for (const store of opened) store.close();
  await server.stop(true);
}
