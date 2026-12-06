// Контракт ядра проверяется с HTTP-имитатором, а изоляция — отдельными тестами.
import assert from "node:assert/strict";
import { requireApproval, SandboxFatalError, setApprovalHandler } from "../src/security.ts";
import type { Tool } from "../src/tools/types.ts";

let requests = 0;
let mode = "normal";
const calls: string[] = [];
const call = (id: string, name: string, args = "{}") => ({
  id, type: "function", function: { name, arguments: args },
});
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    requests++;
    const body = await request.json();
    if (mode === "repeat-edit") {
      return Response.json({ choices: [{ message: { role: "assistant", content: null,
        tool_calls: [call("repeat-" + requests, "edit_file", '{"path":"note.md","old_text":"- ","new_text":"- дело"}')] } }],
        usage: { total_tokens: 15 } });
    }
    if (mode === "checked-batch") {
      return Response.json({ choices: [{ message: { role: "assistant", content: null,
        tool_calls: [call("first", "first"), call("second", "second")] } }], usage: { total_tokens: 15 } });
    }
    const message = body.messages.at(-1).role === "user"
      ? { role: "assistant", content: null, tool_calls: mode === "fatal"
        ? [call("f", "fatal"), call("s", "ok")]
        : [call("1", "ok", '{"value":"тест"}'), call("2", "missing"), call("3", "ok", "{"), call("4", "denied")] }
      : { role: "assistant", content: "Готово" };
    return Response.json({ choices: [{ message }], usage: { total_tokens: 15 } });
  },
});
process.env.GATEWAY_URL = String(server.url);
process.env.GATEWAY_KEY = crypto.randomUUID();
const { createAgent } = await import("../src/agent.ts");
const makeTool = (name: string, run: Tool["run"]): Tool => ({ name, description: name, parameters: {}, run });
const tools = [
  makeTool("ok", async ({ value }) => { calls.push("ok"); return value || "ok"; }),
  makeTool("denied", async () => { throw new Error("отказ пользователя"); }),
  makeTool("fatal", async () => { calls.push("fatal"); throw new SandboxFatalError("ВМ недоступна"); }),
];
let readyChecks = 0;
const ready = async () => { readyChecks++; };
try {
  const agent = createAgent(tools, "test", () => {}, ready);
  assert.equal(await agent.ask("тест"), "Готово");
  assert.equal(requests, 2);
  assert.equal(readyChecks, 6, "Готовность проверяется перед запросами модели и каждым вызовом пакета");
  const results = agent.getHistory().filter((m) => m.role === "tool");
  assert.deepEqual(results.map((m) => m.tool_call_id), ["1", "2", "3", "4"]);
  assert.equal(results[0].content, "тест");
  assert.ok(results.slice(1).every((m) => m.content?.startsWith("Ошибка")));
  mode = "fatal";
  const before = requests;
  const fatalAgent = createAgent(tools, "test", () => {}, ready);
  await assert.rejects(fatalAgent.ask("тест"), SandboxFatalError);
  fatalAgent.reset();
  await assert.rejects(fatalAgent.ask("повтори после /reset"), SandboxFatalError);
  assert.equal(requests, before + 1, "После сбоя песочницы повторного вызова модели нет");
  assert.deepEqual(calls, ["ok", "fatal"], "Инструменты после аварии не исполняются");
  const unavailable = createAgent(tools, "test", () => {}, async () => { throw new SandboxFatalError("нет ВМ"); });
  await assert.rejects(unavailable.ask("тест"), SandboxFatalError);
  assert.equal(requests, before + 1, "Без ВМ даже первая модель не вызывается");
  mode = "normal";
  let checks = 0;
  const lostBetweenSteps = createAgent(tools, "test", () => {}, async () => {
    if (++checks === 2) throw new SandboxFatalError("ВМ остановлена между шагами");
  });
  const beforeLoss = requests;
  await assert.rejects(lostBetweenSteps.ask("тест"), SandboxFatalError);
  assert.equal(requests, beforeLoss + 1, "При сбое после ответа модели инструмент не запускается");
  const beforeMissingImage = requests;
  const missingImage = createAgent([{ ...tools[0], ensureReady: async () => { throw new SandboxFatalError("Нет закреплённого образа MCP"); } }], "test", () => {}, ready);
  await assert.rejects(missingImage.ask("MCP"), SandboxFatalError);
  await assert.rejects(missingImage.compact(), SandboxFatalError);
  assert.equal(requests, beforeMissingImage, "Без образа MCP запрещены диалог и compaction");

  mode = "checked-batch";
  let running = true;
  const checkRunning = async () => { if (!running) throw new SandboxFatalError("ВМ остановлена"); };
  let effects = 0;
  const second = makeTool("second", async () => { effects++; return "n/a"; });
  const batch = createAgent([makeTool("first", async () => { running = false; return "готово"; }), second], "test", () => {}, checkRunning);
  await assert.rejects(batch.ask("Пакет инструментов"), SandboxFatalError);
  assert.equal(effects, 0, "Потеря ВМ между инструментами блокирует следующий вызов");

  running = true;
  setApprovalHandler(async () => { running = false; return true; });
  try {
    const approved = createAgent([makeTool("first", async () => {
      await requireApproval("Изменить календарь", {});
      effects++;
      return "n/a";
    }), second], "test", () => {}, checkRunning);
    await assert.rejects(approved.ask("Изменить календарь"), SandboxFatalError);
    assert.equal(effects, 0, "Положительное решение после потери ВМ не разрешает изменение");
  } finally { setApprovalHandler(async () => false); }
  mode = "repeat-edit";
  let edits = 0;
  const looping = createAgent([makeTool("edit_file", async () => {
    edits++;
    throw new Error("old_text найден два раза");
  })], "test", () => {}, ready);
  const response = await looping.ask("Исправь заметку");
  assert.match(response, /повторяется неудачная замена/);
  assert.equal(edits, 1, "Повтор одинаковой неудачной замены останавливается до подтверждения");
  assert.equal(looping.getHistory().at(-1)?.content, response);
  console.log("✓ Цикл ядра, ошибки инструментов и остановка при сбое песочницы");
} finally {
  await server.stop(true);
}
