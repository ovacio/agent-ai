// Реальные SQLite, HTTP-служба и таймер; Telegram и LLM заменены локальными имитаторами.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Database } from "bun:sqlite";
import { Reminders } from "../src/integrations/reminders.ts";
import { createTelegramReminderDelivery } from "../src/interfaces/telegram-reminders.ts";
import { confirmSharedApproval } from "../src/interfaces/shared-approval.ts";
import type { TelegramApi, TelegramUpdate } from "../src/interfaces/telegram.ts";
import { CliInput } from "../src/cli-input.ts";
import { formatApproval } from "../src/approval-format.ts";
import { openTaskQueue } from "../src/task-queue.ts";
import { setApprovalHandler } from "../src/security.ts";

const root = mkdtempSync(join(tmpdir(), "telegram-reminders-"));
const owner = 123456789;
let now = Date.parse("2026-12-05T10:00:00+07:00");
const draft = { text: "Проверить напоминание", at: "2026-12-05T10:01:00+07:00" };
let store = new Reminders(root, "Asia/Tomsk", () => now, "telegram");
let queue = openTaskQueue(join(root, "queue"));
setApprovalHandler(async () => true);
try {
  for (const extra of [{ approved: true }, { chat_id: owner + 1 }, { delivery: "cli" }]) {
    await assert.rejects(store.create({ ...draft, ...extra }), /допустимы только/);
  }
  const first = await store.create(draft);
  assert.equal(first.delivery, "telegram");
  now += 60000;
  assert.equal(store.deliverDue(() => assert.fail("CLI украл Telegram-напоминание")), 0);
  const delivery = createTelegramReminderDelivery(store, queue, owner);
  assert.equal(delivery.pump(), 1);
  assert.equal(delivery.pump(), 0);
  assert.equal(store.list().reminders[0].deliveryStatus, "queued");
  assert.equal(store.list().reminders[0].status, "pending", "Постановка в очередь ещё не означает доставку");
  const outgoing = queue.nextOutgoing()!;
  assert.equal(outgoing.chat_id, owner);
  assert.ok(delivery.shouldSend(outgoing));
  assert.match(JSON.parse(outgoing.payload).text, /10:01:00/);
  store.close(); queue.close();
  store = new Reminders(root, "Asia/Tomsk", () => now, "telegram");
  queue = openTaskQueue(join(root, "queue"));
  const recovered = createTelegramReminderDelivery(store, queue, owner);
  assert.equal(queue.nextOutgoing()!.unique_key, outgoing.unique_key, "Очередь переживает перезапуск");
  assert.equal(recovered.pump(), 0);
  await store.update({ id: first.id, text: "Перенесено", at: "2026-12-05T10:02:00+07:00" });
  assert.equal(recovered.shouldSend(outgoing), false, "Старая версия из очереди не отправляется");
  queue.delivered(outgoing.id);
  now += 60000;
  assert.equal(recovered.pump(), 1);
  const updated = queue.nextOutgoing()!;
  assert.match(updated.payload, /Перенесено/);
  await store.cancel({ id: first.id });
  assert.equal(recovered.shouldSend(updated), false, "Отмена после постановки в очередь тоже соблюдается");
  queue.delivered(updated.id);

  // Авария между двумя commit: outbox сохранён, но отметка queued откатилась.
  const crash = await store.create({ ...draft, at: "2026-12-05T10:03:00+07:00" });
  now += 60000;
  assert.throws(() => store.queueTelegramDue((row) => {
    queue.outgoing(`reminder:${row.id}:${row.version}`, owner, "Контроль commit");
    throw new Error("crash");
  }));
  assert.equal(store.list().reminders.find((row) => row.id === crash.id)!.deliveryStatus, "pending");
  assert.equal(recovered.pump(), 1);
  const once = queue.nextOutgoing()!;
  recovered.delivered(once); queue.delivered(once.id);
  assert.equal(queue.nextOutgoing(), null, "Одинаковый ключ не создал дубль при восстановлении");
  assert.equal(store.list().reminders.find((row) => row.id === crash.id)!.status, "delivered");
  console.log("✓ Напоминания Telegram: сохранение, отдельный канал, очередь, перенос/отмена и восстановление между commit");
} finally { store.close(); queue.close(); }

// Совместимость с существующей базой: первоначальный канал не подменяется.
{
  const legacy = mkdtempSync(join(tmpdir(), "legacy-reminders-"));
  mkdirSync(join(legacy, ".local"), { mode: 0o700 });
  const path = join(legacy, ".local/reminders.sqlite");
  const db = new Database(path);
  db.exec("CREATE TABLE reminders(id TEXT PRIMARY KEY,text TEXT,at TEXT,timeZone TEXT,status TEXT,version INTEGER)");
  db.run("INSERT INTO reminders VALUES(?,?,?,?,?,?)", [crypto.randomUUID(), "Старое", draft.at, "Asia/Tomsk", "pending", 1]);
  db.close(); chmodSync(path, 0o600);
  const migrated = new Reminders(legacy, "Asia/Tomsk", () => now, "telegram");
  try { assert.equal(migrated.list().reminders[0].delivery, "cli"); }
  finally { migrated.close(); }
}

const request = { action: "calendar.update_event — изменить событие", details: JSON.stringify({
  calendar: "primary", timeZone: "Asia/Tomsk", before: {
    id: "bdfc37fc757941628757dc8b0750cdec", title: "Написать в салон красоты",
    start: "2026-12-06T13:00:00+07:00", end: "2026-12-06T13:05:00+07:00", allDay: false,
    reminders: { useDefault: false },
  }, currentReminders: { useDefault: false },
  changes: { start: "2026-12-06T13:30:00+07:00", end: "2026-12-06T13:35:00+07:00" },
}) };
const readable = formatApproval(request);
assert.match(readable, /Написать в салон красоты/);
assert.match(readable, /Было:.*13:00.*13:05/);
assert.match(readable, /Станет:.*13:30.*13:35/);
assert.match(readable, /Asia\/Tomsk/);
assert.ok(!readable.includes("bdfc37") && !readable.includes('"changes"'));
const changes = JSON.parse(request.details);
changes.changes.title = "Другое название"; changes.changes.location = ""; changes.changes.reminderMinutes = null;
assert.match(formatApproval({ ...request, details: JSON.stringify(changes) }), /Другое название[\s\S]*убрать[\s\S]*выключить/);
changes.changes.newUnknownEffect = true;
assert.match(formatApproval({ ...request, details: JSON.stringify(changes) }), /newUnknownEffect/, "Новый эффект нельзя скрыть оформлением");
assert.equal(formatApproval({ action: "shell", details: "not-json" }), "shell\n\nnot-json");

// Общая служба доставляет по таймеру даже при ожидающем подтверждении и закрытом CLI.
let modelCalls = 0;
const model = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
  modelCalls++; return Response.json({ error: "В этом тесте модель не нужна" }, { status: 500 });
} });
process.env.GATEWAY_URL = String(model.url);
process.env.GATEWAY_KEY = crypto.randomUUID();
const { startAgentService } = await import("../src/service.ts");
const directory = join(root, "service-queue");
store = new Reminders(root, "Asia/Tomsk", () => now, "telegram");
queue = openTaskQueue(directory);
let offline = true;
let attempts = 0;
const messages: { chat_id: number; text: string; reply_markup?: unknown }[] = [];
const updates: TelegramUpdate[] = [];
const fakeTelegram: Pick<TelegramApi, "call"> = { async call<T>(method: string, body: object): Promise<T> {
  if (method === "getUpdates") { await Bun.sleep(10); return updates.splice(0, 100) as T; }
  if (method === "sendMessage") {
    attempts++;
    if (offline) throw new Error("Telegram временно недоступен");
    messages.push(body as typeof messages[number]);
  }
  return {} as T;
} };
const key = crypto.randomUUID();
let service = startAgentService({ directory, key, port: 0, tools: [], systemPrompt: "test", reminders: store,
  telegram: { owner, token: "mock-token" }, telegramApi: fakeTelegram, ensureReady: async () => {} });
async function until(test: () => boolean | Promise<boolean>) {
  const end = Date.now() + 7000;
  while (Date.now() < end) { if (await test()) return; await Bun.sleep(20); }
  throw new Error("Не дождались доставки/подтверждения");
}
const api = async (path: string) => {
  const response = await fetch(service.url.replace(/\/$/, "") + path, { headers: { Authorization: "Bearer " + key }, proxy: false });
  assert.equal(response.status, 200); return response.json();
};
try {
  setApprovalHandler(async () => true);
  const scheduled = await store.create({ text: "Сработало без CLI и LLM", at: "2026-12-05T10:04:00+07:00" });
  now += 60000;
  await until(() => attempts > 0);
  assert.equal(store.list().reminders.find((row) => row.id === scheduled.id)!.deliveryStatus, "queued");
  service.stop(); await service.done;
  offline = false;
  service = startAgentService({ directory, key, port: 0, tools: [], systemPrompt: "test", reminders: store,
    telegram: { owner, token: "mock-token" }, telegramApi: fakeTelegram, ensureReady: async () => {} });
  await until(() => messages.some((message) => message.text.includes("Сработало без CLI и LLM")));
  assert.equal(store.list().reminders.find((row) => row.id === scheduled.id)!.status, "delivered");
  assert.equal(modelCalls, 0);

  const task = queue.enqueue({ id: crypto.randomUUID(), channel: "cli", question: "Перенести событие" });
  queue.claim();
  const cursor = (await api("/approval-events")).cursor;
  const approvalId = queue.requestApproval(task.id, request, owner);
  const source = new PassThrough(), output = new PassThrough();
  const input = new CliInput(source, output, true);
  let localDecisions = 0;
  const waiting = confirmSharedApproval(input, approvalId, {
    approvals: () => api("/approvals"),
    decide: async () => { localDecisions++; },
  });
  source.write("неоконченный ответ");
  try {
    const duringApproval = await store.create({ text: "Доставка во время подтверждения", at: "2026-12-05T10:05:00+07:00" });
    now += 60000;
    await until(() => messages.some((message) => message.text.includes(duringApproval.text)));
    assert.equal(queue.get(task.id)!.status, "waiting_approval", "Таймер работает независимо от ожидающего действия");
    updates.push({ update_id: 1, callback_query: { id: "click", from: { id: owner },
      message: { chat: { id: owner, type: "private" } }, data: "yes:" + approvalId } });
    await until(async () => (await api("/approval-events?after=" + cursor)).events.length === 1);
    assert.equal(await waiting, "remote", "Не требует Enter после ответа в Telegram");
    assert.equal(localDecisions, 0, "Отмена ожидания CLI не подменяет согласие Telegram отказом");
    assert.equal(queue.approval(approvalId)!.decision, 1);
    const events = await api("/approval-events?after=" + cursor);
    assert.match(events.events[0].text, /разрешено в Telegram/);
    assert.equal(queue.decide(approvalId, false), false);
    assert.equal((await api("/approval-events?after=" + cursor)).events.length, 1, "Решение/уведомление одноразово");
    const next = input.nextMessage(); source.write("следующий вопрос\r");
    assert.equal(await next, "следующий вопрос", "Черновик подтверждения не переносится в вопрос");
  } finally { input.close(); }
  await until(() => messages.some((message) => message.text.includes("Изменить событие")));
  const approvalMessage = messages.find((message) => message.text.includes("Изменить событие"))!;
  assert.ok(!approvalMessage.text.includes(task.id) && !approvalMessage.text.includes(approvalId));
  assert.ok(approvalMessage.reply_markup);
  assert.ok(messages.every((message) => message.chat_id === owner));
  queue.resume(task.id);
  const denied = queue.requestApproval(task.id, request, owner);
  const beforeDenial = queue.approvalEvents().cursor;
  updates.push({ update_id: 2, callback_query: { id: "no", from: { id: owner },
    message: { chat: { id: owner, type: "private" } }, data: "no:" + denied } });
  await until(() => queue.approval(denied)!.decision === 0);
  assert.equal(queue.approval(denied)!.decision, 0);
  assert.match(queue.approvalEvents(beforeDenial).events[0].text, /отклонено в Telegram/);
  assert.equal(modelCalls, 0);
  console.log("✓ Общий процесс: таймер Telegram без CLI/LLM и во время подтверждения, повтор после сбоя/перезапуска, читаемое подтверждение и разблокировка CLI");
} finally {
  service.stop(); await service.done;
  queue.close(); store.close(); setApprovalHandler(async () => false);
  await model.stop(true);
}
