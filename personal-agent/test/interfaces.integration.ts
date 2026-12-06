// Реальные очередь, HTTP-служба и ядро. Имитируются Telegram и LiteLLM.
import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { PassThrough } from "node:stream";
import { CliInput } from "../src/cli-input.ts";
import { acceptTelegramUpdate, type TelegramApi } from "../src/interfaces/telegram.ts";

const directory = mkdtempSync(join(tmpdir(), "shared-agent-"));
let modelCalls = 0;
let seenProject = false;
let toolCalls = 0;
let askTool = false;
const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  const body = await request.json();
  if (new URL(request.url).pathname.endsWith("/embeddings")) {
    return Response.json({ data: body.input.map((_: string, index: number) => ({ index, embedding: [1, 0, 0] })),
      usage: { total_tokens: 1 } });
  }
  modelCalls++;
  seenProject ||= body.messages.some((entry: { content: string }) => entry.content?.includes("Северный маяк"));
  const message = askTool && body.messages.at(-1).role === "user"
    ? { role: "assistant", content: null, tool_calls: [{
      id: "write", type: "function", function: { name: "action", arguments: '{"text":"ровно это"}' },
    }] }
    : { role: "assistant", content: "Продолжаем проект Северный маяк." };
  return Response.json({ choices: [{ message }], usage: { total_tokens: 1, prompt_tokens: 1 } });
} });
process.env.GATEWAY_URL = String(model.url);
process.env.GATEWAY_KEY = crypto.randomUUID();
process.env.AGENT_DATA_DIR = directory;
let portRequests = 0;
const portListener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
  portRequests++;
  return Response.json({ directory });
} });
process.env.AGENT_PORT = String(portListener.port);
const { createServiceClient } = await import("../src/service-client.ts");
const { startAgentService } = await import("../src/service.ts");
const { openTaskQueue } = await import("../src/task-queue.ts");
const { openMemory } = await import("../src/memory.ts");
const { config } = await import("../src/config.ts");
const { requireApproval, SandboxFatalError } = await import("../src/security.ts");
const queue = openTaskQueue(directory);
const owner = 123456789;
const tools = [{
  name: "action", description: "Действие с подтверждением", parameters: {},
  run: async (args: object) => {
    await requireApproval("Точное действие", args);
    toolCalls++;
    return "Выполнено";
  },
}];
let service = startAgentService({
  directory, tools, systemPrompt: "Общая память", ensureReady: async () => {},
});
const api = async (path: string, body?: object) => {
  const response = await fetch("http://localhost" + path, {
    unix: service.socket, method: body ? "POST" : "GET", headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined, proxy: false,
  });
  return { status: response.status, data: await response.json() };
};
async function until(test: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await test()) return;
    await Bun.sleep(20);
  }
  throw new Error("Не дождались результата");
}
try {
  assert.equal((await createServiceClient().health()).stopping, false);
  assert.equal(statSync(service.socket).mode & 0o777, 0o600);
  assert.equal(portRequests, 0, "CLI не отправляет запросов на прежний TCP-порт");
  acceptTelegramUpdate(queue, { update_id: 1, message: {
    from: { id: owner + 1 }, chat: { id: owner + 1, type: "private" }, text: "чужая задача",
  } }, owner);
  await Bun.sleep(100);
  assert.equal(modelCalls, 0);
  // Достигнутый лимит не блокирует /reset, в том числе вставленный в CLI.
  const originalLimit = config.maxTokensUsed;
  config.maxTokensUsed = 100000;
  const seed = openMemory(join(directory, "dialogue.sqlite"));
  seed.save({ history: [{ role: "system", content: "test" }], tokensUsed: 108030, activeTurns: [] },
    { id: "before-reset", messages: [{ role: "user", content: "Архив до сброса" }, { role: "assistant", content: "Сохранено" }] });
  seed.close();
  const limited = await api("/tasks", { id: crypto.randomUUID(), question: "Ещё вопрос", kind: "ask" });
  await until(() => queue.get(limited.data.id)?.status === "completed");
  assert.match(queue.get(limited.data.id)!.result!, /Лимит токенов/);
  const beforeReset = modelCalls;
  const source = new PassThrough(), output = new PassThrough();
  const input = new CliInput(source, output, true);
  const pending = input.nextMessage();
  source.write("\x1b[200~/reset\n\x1b[201~\r");
  const command = (await pending)!.trim();
  const reset = await api("/tasks", { id: crypto.randomUUID(), question: command, kind: !input.literalMessage && command === "/reset" ? "reset" : "ask" });
  input.close();
  await until(() => queue.get(reset.data.id)?.status === "completed");
  assert.equal(queue.get(reset.data.id)!.kind, "reset");
  assert.match(queue.get(reset.data.id)!.result!, /Начат новый диалог/);
  assert.equal(modelCalls, beforeReset, "Reset не вызывает модель даже при исчерпанном лимите");
  const cleared = openMemory(join(directory, "dialogue.sqlite"));
  assert.equal(cleared.state?.tokensUsed, 0);
  assert.equal(cleared.state?.history.length, 1);
  assert.ok(cleared.getTurn("before-reset"), "Долговременный архив сохраняется");
  cleared.close();
  const resumed = await api("/tasks", { id: crypto.randomUUID(), question: "После сброса" });
  await until(() => queue.get(resumed.data.id)?.status === "completed");
  assert.ok(modelCalls > beforeReset, "После reset вопросы снова доходят до шлюза");
  config.maxTokensUsed = originalLimit;
  console.log("✓ Вставленный /reset проходит при лимите 108030: счётчик обнулён без LLM, архив сохранён, работа продолжается");
  acceptTelegramUpdate(queue, { update_id: 2, message: {
    from: { id: owner }, chat: { id: owner, type: "private" }, text: "Мой проект — Северный маяк",
  } }, owner);
  const telegramTask = queue.list()[0];
  await until(() => queue.get(telegramTask.id)?.status === "completed");
  seenProject = false;
  const cliTask = await api("/tasks", { id: crypto.randomUUID(), question: "Продолжим", parentId: telegramTask.id });
  await until(() => queue.get(cliTask.data.id)?.status === "completed");
  assert.ok(seenProject, "Начатый в Telegram проект доступен в CLI");

  askTool = true;
  const withTool = await api("/tasks", { id: crypto.randomUUID(), question: "Выполни действие" });
  await until(() => queue.pendingApprovals().length > 0);
  const approval = queue.pendingApprovals()[0];
  acceptTelegramUpdate(queue, { update_id: 3, callback_query: {
    id: "consent", from: { id: owner }, message: { chat: { id: owner, type: "private" } },
    data: "yes:" + approval.id,
  } }, owner);
  assert.equal(queue.approval(approval.id)?.decision, null);
  assert.equal(toolCalls, 0);
  assert.equal((await api("/approvals/" + approval.id, { accepted: true })).status, 200);
  await until(() => queue.get(withTool.data.id)?.status === "completed");
  assert.equal(toolCalls, 1, "Задача CLI требует локального подтверждения");
  assert.equal((await api("/approvals/" + approval.id, { accepted: true })).status, 409);
  askTool = false;

  service.stop();
  await service.done;
  service = startAgentService({ directory, tools, systemPrompt: "Актуальная инструкция", ensureReady: async () => {} });
  seenProject = false;
  const afterRestart = await api("/tasks", { id: crypto.randomUUID(), question: "Как называется проект?" });
  await until(() => queue.get(afterRestart.data.id)?.status === "completed");
  assert.ok(seenProject, "Общая память переживает перезапуск процесса");

  service.stop();
  await service.done;
  // Авария между сохранением ответа и статусом задачи не повторяет инструменты.
  const recoveredId = crypto.randomUUID();
  queue.enqueue({ id: recoveredId, channel: "cli", question: "Уже выполнено" });
  queue.claim();
  const memory = openMemory(join(directory, "dialogue.sqlite"));
  memory.save(memory.state!, { id: recoveredId, messages: [{ role: "assistant", content: "Сохранённый ответ" }] });
  memory.close();
  const before = modelCalls;
  service = startAgentService({ directory, tools, systemPrompt: "test", ensureReady: async () => {} });
  assert.equal(queue.get(recoveredId)?.status, "completed");
  assert.equal(queue.get(recoveredId)?.result, "Сохранённый ответ");
  assert.equal(modelCalls, before);

  service.stop();
  await service.done;
  const interruptedId = crypto.randomUUID();
  queue.enqueue({ id: interruptedId, channel: "telegram", question: "Незавершённое действие" });
  queue.claim();
  service = startAgentService({ directory, tools, systemPrompt: "test", ensureReady: async () => {} });
  assert.equal(queue.get(interruptedId)?.status, "interrupted");
  assert.equal(modelCalls, before, "Неизвестный результат не вызывает автоматический повтор");

  service.stop();
  await service.done;
  let provided = false;
  const deliveries: object[] = [];
  const fakeTelegram: Pick<TelegramApi, "call"> = {
    async call<T>(method: string, body: object): Promise<T> {
      if (method === "getUpdates") {
        await Bun.sleep(20);
        if (provided) return [] as T;
        provided = true;
        return [{ update_id: 10, message: {
          from: { id: owner }, chat: { id: owner, type: "private" }, text: "Продолжим из бота после перезапуска",
        } }] as T;
      }
      if (method === "sendMessage") deliveries.push(body);
      return {} as T;
    },
  };
  service = startAgentService({ directory, tools, systemPrompt: "test", ensureReady: async () => {},
    telegram: { owner, token: "test-token" }, telegramApi: fakeTelegram });
  await until(() => deliveries.some((body) => JSON.stringify(body).includes("Продолжаем проект")));
  assert.ok(deliveries.every((body) => (body as { chat_id: number }).chat_id === owner));
  assert.equal(queue.state("telegram.offset:test-token"), "11");
  askTool = true;
  const localTask = await api("/tasks", { id: crypto.randomUUID(), question: "Проверь старое подтверждение" });
  await until(() => queue.pendingApprovals().length === 1);
  const localApproval = queue.pendingApprovals()[0];
  queue.outgoing("approval:" + localApproval.id, owner, "старые аргументы CLI");
  queue.outgoing("test:delivery", owner, "проверка очереди Telegram");
  await until(() => deliveries.some((body) => JSON.stringify(body).includes("проверка очереди Telegram")));
  assert.ok(deliveries.every((body) => !JSON.stringify(body).includes("старые аргументы CLI")));
  assert.equal((await api("/approvals/" + localApproval.id, { accepted: false })).status, 200);
  await until(() => queue.get(localTask.data.id)?.status === "completed");
  askTool = false;
  console.log("✓ Long polling и очередь исходящих ответов доставляют результат только владельцу");

  // Повторная постановка того же ID идемпотентна, иной текст с тем же ID отклонён.
  const duplicate = { id: crypto.randomUUID(), question: "Повтор доставки" };
  const first = await api("/tasks", duplicate);
  assert.equal((await api("/tasks", duplicate)).data.id, first.data.id);
  assert.equal((await api("/tasks", { ...duplicate, question: "другой текст" })).status, 400);
  await until(() => queue.get(first.data.id)?.status === "completed");
  service.stop();
  await service.done;
  const beforeFailure = modelCalls;
  service = startAgentService({ directory, tools, systemPrompt: "test",
    ensureReady: async () => { throw new SandboxFatalError("ВМ остановлена"); } });
  const failed = await api("/tasks", { id: crypto.randomUUID(), question: "Проверка отказа" });
  await until(() => queue.get(failed.data.id)?.status === "failed");
  assert.equal((await api("/tasks")).status, 200, "Очередь можно просмотреть после отказа");
  assert.equal((await api("/tasks", { id: crypto.randomUUID(), question: "Новый запрос" })).status, 503);
  assert.equal(modelCalls, beforeFailure, "Без песочницы модель не вызывается");
  console.log("✓ CLI ↔ Telegram: общая память, очередь, подтверждения, перезапуск и восстановление без повторов");
} finally {
  service.stop();
  await service.done;
  queue.close();
  await portListener.stop(true);
  await model.stop(true);
}
