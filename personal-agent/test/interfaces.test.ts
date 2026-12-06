import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { openTaskQueue, splitMessage } from "../src/task-queue.ts";
import { acceptTelegramUpdate, TelegramApi } from "../src/interfaces/telegram.ts";

const owner = 123456789;
const directory = mkdtempSync(join(tmpdir(), "interfaces-"));
const queue = openTaskQueue(directory);
const other = openTaskQueue(directory);
const message = (update: number, from: number, text: string, type = "private") => ({
  update_id: update, message: { from: { id: from }, chat: { id: from, type }, text },
});

try {
  acceptTelegramUpdate(queue, message(1, owner + 1, "Прочитай память"), owner);
  acceptTelegramUpdate(queue, message(2, owner, "Прочитай память", "group"), owner);
  assert.equal(queue.list().length, 0, "Чужой аккаунт и группы не создают задач");
  const update = message(3, owner, "Мой проект — Северный маяк");
  acceptTelegramUpdate(queue, update, owner);
  acceptTelegramUpdate(queue, update, owner);
  assert.equal(queue.list().length, 1, "Повтор update_id не создаёт вторую задачу");
  assert.equal(queue.state("telegram.offset:default"), "4");
  const first = queue.list()[0];
  const second = queue.enqueue({ id: crypto.randomUUID(), channel: "cli", question: "Продолжи проект", parentId: first.id });
  assert.equal(queue.claim()?.id, first.id);
  assert.equal(other.claim(), null, "Два клиента не запускают задачи одновременно");
  const approval = queue.requestApproval(first.id, { action: "write_file", details: '{"path":"note.txt","content":"точный текст"}' }, owner);
  acceptTelegramUpdate(queue, { update_id: 4, callback_query: {
    id: "foreign", from: { id: owner + 1 },
    message: { chat: { id: owner, type: "private" } }, data: "yes:" + approval,
  } }, owner);
  assert.equal(queue.approval(approval)?.decision, null);
  acceptTelegramUpdate(queue, { update_id: 5, callback_query: {
    id: "own", from: { id: owner },
    message: { chat: { id: owner, type: "private" } }, data: "yes:" + approval,
  } }, owner);
  assert.equal(queue.approval(approval)?.decision, 1);
  assert.equal(queue.decide(approval, true), false, "Согласие одноразовое");
  queue.finish(first.id, "completed", "Готово", owner);
  assert.equal(other.claim()?.id, second.id);
  const command = queue.requestApproval(second.id, { action: "shell", details: '{"command":"только в CLI"}' }, owner);
  assert.equal(queue.pendingTelegramApproval(command), false);
  assert.equal(queue.decide(command, true, "telegram"), false, "Telegram не подтверждает операцию из CLI");
  assert.equal(queue.decide(command, true, "cli"), true);
  assert.equal(queue.nextOutgoing()?.payload.includes("только в CLI"), false);
  queue.resume(second.id);
  const expired = queue.requestApproval(second.id, { action: "shell", details: "{}" });
  const db = new Database(join(directory, "tasks.sqlite"));
  db.run("UPDATE approvals SET expires_at=0 WHERE id=?", [expired]);
  db.close();
  assert.equal(queue.decide(expired, true), false, "Истёкшее согласие не разрешает действие");
  queue.finish(second.id, "failed", "Отказ");

  queue.acquireRuntime("one");
  assert.throws(() => other.acquireRuntime("two"), /уже запущен/);
  queue.releaseRuntime("one");
  other.acquireRuntime("two");
  other.releaseRuntime("two");
  queue.putState("runtime", JSON.stringify({ pid: 99999999, instance: "dead-process" }));
  queue.acquireRuntime("after-crash");
  queue.releaseRuntime("after-crash");

  const pieces = splitMessage("🙂".repeat(5000));
  assert.ok(pieces.every((piece) => piece.length <= 3500));
  assert.equal(pieces.join(""), "🙂".repeat(5000));
  assert.ok(pieces.every((piece) => !/[\uD800-\uDBFF]$/.test(piece)));

  const pending = queue.nextOutgoing()!;
  queue.deliveryFailed(pending.id, 10);
  await Bun.sleep(20);
  assert.equal(queue.nextOutgoing()!.id, pending.id);
  queue.delivered(pending.id);
  assert.notEqual(queue.nextOutgoing()?.id, pending.id);
  const longId = crypto.randomUUID();
  queue.enqueue({ id: longId, channel: "cli", question: "a".repeat(65536) });
  assert.equal(queue.get(longId)?.question.length, 65536);
  assert.throws(() => queue.enqueue({ id: crypto.randomUUID(), channel: "cli", question: "a".repeat(65537) }));
  const count = queue.list().length;
  acceptTelegramUpdate(queue, update, owner, "another-bot");
  assert.equal(queue.list().length, count + 1, "Новый бот имеет собственную область update_id");
  console.log("✓ Интерфейсы: владелец, приватный чат, дедупликация, FIFO, согласия, блокировка процесса и доставка");
} finally {
  queue.close();
  other.close();
}

// Полное описание должно прийти раньше кнопок, включая повтор после ошибки первой части.
{
  const partsQueue = openTaskQueue(mkdtempSync(join(tmpdir(), "approval-parts-")));
  try {
    const task = partsQueue.enqueue({ id: crypto.randomUUID(), channel: "telegram", question: "Запись длинного файла" });
    partsQueue.claim();
    partsQueue.requestApproval(task.id, { action: "write_file", details: JSON.stringify({ path: "test.txt", content: "текст ".repeat(1500) }) }, owner);
    const head = partsQueue.nextOutgoing()!;
    assert.ok(!JSON.parse(head.payload).reply_markup);
    partsQueue.deliveryFailed(head.id, 100);
    assert.equal(partsQueue.nextOutgoing(), null, "Кнопки не обгоняют неотправленное описание");
    partsQueue.outgoing("independent-reminder", owner, "Не связано с подтверждением");
    const independent = partsQueue.nextOutgoing()!;
    assert.match(independent.payload, /Не связано/);
    partsQueue.delivered(independent.id);
    await Bun.sleep(120);
    const parts: { text: string; reply_markup?: unknown }[] = [];
    for (let item; (item = partsQueue.nextOutgoing());) {
      parts.push(JSON.parse(item.payload));
      partsQueue.delivered(item.id);
    }
    assert.ok(parts.length > 1);
    assert.ok(parts.at(-1)!.reply_markup);
    assert.ok(parts.slice(0, -1).every((part) => !part.reply_markup));
    assert.ok(parts.map((part) => part.text).join("").includes("текст ".repeat(1500)));
  } finally { partsQueue.close(); }
}

// Ошибки транспорта Telegram не содержат токен даже при сетевой ошибке.
const originalFetch = globalThis.fetch;
const secret = "123456:private-telegram-token-0123456789";
try {
  globalThis.fetch = (async () => { throw new Error("https://api.telegram.org/bot" + secret); }) as unknown as typeof fetch;
  await assert.rejects(new TelegramApi(secret).call("getMe", {}), (error: unknown) =>
    error instanceof Error && !error.message.includes(secret) && /Telegram API/.test(error.message));
} finally { globalThis.fetch = originalFetch; }
