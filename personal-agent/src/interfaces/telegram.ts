import type { Outgoing, TaskQueue } from "../task-queue.ts";
import { formatApproval } from "../approval-format.ts";

export type TelegramSettings = { token: string; owner: number };
type TelegramUser = { id: number; is_bot?: boolean };
type TelegramMessage = { from?: TelegramUser; chat: { id: number; type: string }; text?: string; message_id?: number };
export type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: { id: string; from: TelegramUser; message?: TelegramMessage; data?: string };
};

export function telegramSettings(): TelegramSettings | undefined {
  const token = process.env.TELEGRAM_BOT_TOKEN || "";
  const ownerText = process.env.TELEGRAM_OWNER_ID || "";
  if (!token && !ownerText) return undefined;
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new Error("Некорректный TELEGRAM_BOT_TOKEN.");
  if (!ownerText) throw new Error("Для Telegram сначала выполните bun run telegram:pair.");
  const owner = Number(ownerText);
  if (!Number.isSafeInteger(owner) || owner <= 0) throw new Error("TELEGRAM_OWNER_ID должен быть положительным числовым ID.");
  return { token, owner };
}

export class TelegramApi {
  constructor(private token: string) {}
  async call<T>(method: string, body: object, signal?: AbortSignal): Promise<T> {
    try {
      const response = await fetch("https://api.telegram.org/bot" + this.token + "/" + method, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        redirect: "error", proxy: false, signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(35000)]) : AbortSignal.timeout(35000),
      });
      const data = await response.json();
      if (!response.ok || data?.ok !== true) throw new Error();
      return data.result as T;
    } catch {
      // URL API содержит токен. Ошибки fetch и тело ответа наружу не передаются.
      throw new Error("Telegram API недоступен или отклонил запрос.");
    }
  }
}

export const telegramHelp = "Общая память с CLI подключена. Отправьте текст задачи.\n" +
  "/tasks — общая очередь\n/task ID — результат задачи\n/continue ID текст — продолжить задачу\n" +
  "/reset — новый общий диалог\nИзменения файлов и команды подтверждаются отдельными кнопками.";

export function acceptTelegramUpdate(queue: TaskQueue, update: TelegramUpdate, owner: number, scope = "default", canEnqueue = true) {
  let callback: { id: string; text: string; notice?: string } | undefined;
  queue.acceptTelegram(update.update_id, () => {
    const message = update.message;
    const query = update.callback_query;
    const ownMessage = message?.from?.id === owner && !message.from.is_bot &&
      message.chat.type === "private" && message.chat.id === owner;
    const ownCallback = query?.from.id === owner && !query.from.is_bot &&
      query.message?.chat.type === "private" && query.message.chat.id === owner;
    if (ownCallback) {
      const match = /^(yes|no):([a-f0-9-]{36})$/.exec(query.data || "");
      const changed = Boolean(match && queue.decide(match[2], match[1] === "yes", "telegram"));
      callback = { id: query.id, text: changed ? (match![1] === "yes" ? "Действие разрешено" : "Действие отклонено") : "Подтверждение уже закрыто или истекло" };
      if (changed) {
        const approval = queue.approval(match![2])!;
        callback.notice = "Telegram: " + callback.text + " · " + formatApproval(approval).split("\n").slice(0, 2).join(" · ");
      }
      return;
    }
    if (!ownMessage || typeof message.text !== "string") return;
    const text = message.text.trim();
    const reply = (answer: string) => queue.outgoing("update:" + update.update_id, owner, answer);
    if (!text) return;
    if (text === "/start" || text === "/help") { reply(telegramHelp); return; }
    if (text === "/tasks") {
      const tasks = queue.list();
      reply(tasks.map((task) => task.id + " · " + task.status + " · " + task.question.slice(0, 80)).join("\n") || "Очередь пуста.");
      return;
    }
    const taskCommand = /^\/task\s+([a-f0-9-]{36})$/.exec(text);
    if (taskCommand) {
      const task = queue.get(taskCommand[1]);
      reply(task ? task.id + " · " + task.status + "\n" + (task.result || task.question) : "Задача не найдена.");
      return;
    }
    const continuation = /^\/continue\s+([a-f0-9-]{36})\s+([\s\S]+)$/.exec(text);
    if (text.startsWith("/") && text !== "/reset" && !continuation) { reply(telegramHelp); return; }
    if (!canEnqueue) {
      reply("Исполнение остановлено после ошибки песочницы. Перезапустите общий процесс агента.");
      return;
    }
    try {
      const task = queue.enqueue({
        id: crypto.randomUUID(), channel: "telegram",
        kind: text === "/reset" ? "reset" : "ask",
        question: continuation?.[2] || text, parentId: continuation?.[1],
      });
      reply("Задача принята: " + task.id + "\nЕё можно продолжить в CLI.");
    } catch {
      reply("Задача не принята. Проверьте ID исходной задачи и размер сообщения.");
    }
  }, scope);
  return callback;
}

export async function runTelegram(
  queue: TaskQueue, settings: TelegramSettings, signal: AbortSignal,
  log: (text: string) => void,
  api: Pick<TelegramApi, "call"> = new TelegramApi(settings.token),
  canEnqueue = () => true,
  delivery?: { shouldSend: (item: Outgoing) => boolean; delivered: (item: Outgoing) => void },
) {
  const scope = settings.token.split(":")[0];
  const poll = async () => {
    let reported = false;
    while (!signal.aborted) {
      try {
        const updates = await api.call<TelegramUpdate[]>("getUpdates", {
          offset: Number(queue.state("telegram.offset:" + scope) || 0),
          timeout: 25, allowed_updates: ["message", "callback_query"], limit: 100,
        }, signal);
        if (!Array.isArray(updates)) throw new Error("Некорректный ответ Telegram.");
        for (const update of updates) {
          const callback = acceptTelegramUpdate(queue, update, settings.owner, scope, canEnqueue());
          if (callback) {
            if (callback.notice) log(callback.notice.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " "));
            try { await api.call("answerCallbackQuery", { callback_query_id: callback.id, text: callback.text }, signal); }
            catch { /* Решение уже сохранено. Повторное нажатие не повторит действие. */ }
          }
        }
        reported = false;
      } catch {
        if (!signal.aborted && !reported) log("Telegram временно недоступен. Повтор через несколько секунд.");
        reported = true;
        await Bun.sleep(1000);
      }
    }
  };
  const send = async () => {
    while (!signal.aborted) {
      const outgoing = queue.nextOutgoing();
      if (!outgoing) { await Bun.sleep(200); continue; }
      if (outgoing.chat_id !== settings.owner) { queue.delivered(outgoing.id); continue; }
      try {
        if (outgoing.unique_key.startsWith("approval:")) {
          const approval = /^approval:([a-f0-9-]{36}):\d+$/.exec(outgoing.unique_key);
          if (!approval || !queue.pendingTelegramApproval(approval[1])) { queue.delivered(outgoing.id); continue; }
        }
        if (delivery && !delivery.shouldSend(outgoing)) { queue.delivered(outgoing.id); continue; }
        await api.call("sendMessage", { chat_id: settings.owner, ...JSON.parse(outgoing.payload) }, signal);
        delivery?.delivered(outgoing);
        queue.delivered(outgoing.id);
      } catch {
        queue.deliveryFailed(outgoing.id, Math.min(60000, 1000 * 2 ** Math.min(outgoing.attempts, 6)));
      }
    }
  };
  await Promise.all([poll(), send()]);
}
