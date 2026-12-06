import { chmodSync, unlinkSync } from "node:fs";
import { prepareAgentContext } from "./agent-context.ts";
import { openTaskQueue } from "./task-queue.ts";
import { createTaskWorker } from "./task-worker.ts";
import { dataDirectory, localSocketInfo, serviceSocket } from "./runtime-paths.ts";
import { telegramSettings, runTelegram, type TelegramApi, type TelegramSettings } from "./interfaces/telegram.ts";
import type { Tool } from "./tools/types.ts";
import type { Reminders } from "./integrations/reminders.ts";
import { createTelegramReminderDelivery } from "./interfaces/telegram-reminders.ts";

export function startAgentService(options: {
  directory: string; tools: Tool[]; systemPrompt: string;
  telegram?: TelegramSettings; telegramApi?: Pick<TelegramApi, "call">; ensureReady?: () => Promise<unknown>;
  reminders?: Reminders;
}) {
  const socket = serviceSocket(options.directory);
  const queue = openTaskQueue(options.directory);
  const instance = crypto.randomUUID();
  try { queue.acquireRuntime(instance); }
  catch (error) { queue.close(); throw error; }
  const controller = new AbortController();
  const worker = createTaskWorker(queue, options.directory, options.tools, options.systemPrompt, {
    owner: options.telegram?.owner, ensureReady: options.ensureReady, signal: controller.signal,
  });
  try { worker.recover(); }
  catch (error) { queue.releaseRuntime(instance); queue.close(); throw error; }

  let server: ReturnType<typeof Bun.serve> | undefined;
  const oldMask = process.umask(0o177);
  try {
    // Монопольная запись в очередь уже закреплена за этим процессом.
    if (localSocketInfo(socket)) unlinkSync(socket);
    server = Bun.serve({ unix: socket, maxRequestBodySize: 512 * 1024,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        try {
          if (request.method === "GET") {
            if (path === "/health") return Response.json({
              ready: true, stopping: controller.signal.aborted, halted: worker.halted, telegram: Boolean(options.telegram),
              directory: options.directory,
            });
            if (path === "/tasks") return Response.json(queue.list());
            if (path === "/approvals") return Response.json(queue.pendingApprovals());
            if (path === "/approval-events") {
              const after = new URL(request.url).searchParams.get("after");
              return Response.json(queue.approvalEvents(after === null ? undefined : Number(after)));
            }
            const match = /^\/tasks\/([a-f0-9-]{36})$/.exec(path);
            if (match) {
              const task = queue.get(match[1]);
              return task ? Response.json({ task, events: queue.events(task.id) })
                : Response.json({ error: "Задача не найдена." }, { status: 404 });
            }
          }
          if (request.method === "POST") {
            if (path === "/shutdown") {
              controller.abort();
              return Response.json({ stopping: true });
            }
            const body = await request.json();
            if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
            if (path === "/tasks") {
              if (controller.signal.aborted) return Response.json({ error: "Общий процесс завершает работу." }, { status: 503 });
              if (worker.halted) return Response.json({ error: "Песочница остановила исполнение. Перезапустите общий процесс агента." }, { status: 503 });
              const task = queue.enqueue({
                id: body.id, channel: "cli", kind: body.kind, question: body.question, parentId: body.parentId,
              });
              return Response.json(task);
            }
            const match = /^\/approvals\/([a-f0-9-]{36})$/.exec(path);
            if (match && typeof body.accepted === "boolean") {
              const changed = queue.decide(match[1], body.accepted);
              return Response.json({ changed }, { status: changed ? 200 : 409 });
            }
          }
          return Response.json({ error: "Маршрут не найден." }, { status: 404 });
        } catch {
          return Response.json({ error: "Некорректный запрос или задача." }, { status: 400 });
        }
      },
    });
    chmodSync(socket, 0o600);
  } catch (error) {
    void server?.stop(true);
    queue.releaseRuntime(instance);
    queue.close();
    throw error;
  } finally {
    process.umask(oldMask);
  }

  const reminderDelivery = options.telegram && options.reminders
    ? createTelegramReminderDelivery(options.reminders, queue, options.telegram.owner) : undefined;
  let reminderError: unknown;
  const reminderTimer = reminderDelivery ? setInterval(() => {
    try { reminderDelivery.pump(); }
    catch (error) { reminderError = error; controller.abort(); }
  }, 1000) : undefined;
  const done = (async () => {
    const telegram = options.telegram
      ? runTelegram(queue, options.telegram, controller.signal, console.log, options.telegramApi,
          () => !worker.halted && !controller.signal.aborted, reminderDelivery) : Promise.resolve();
    try {
      while (!controller.signal.aborted) {
        if (!(await worker.runNext())) await Bun.sleep(100);
      }
      if (reminderError) throw new Error("Очередь напоминаний недоступна. Общий процесс остановлен; проверьте .local и перезапустите его.");
    } finally {
      clearInterval(reminderTimer);
      controller.abort();
      await telegram;
      await server.stop(true);
      queue.releaseRuntime(instance);
      queue.close();
    }
  })();
  return { socket, stop: () => controller.abort(), done };
}

if (import.meta.main) {
  let context: Awaited<ReturnType<typeof prepareAgentContext>> | undefined;
  try {
    const telegram = telegramSettings();
    context = await prepareAgentContext(console.log);
    const service = startAgentService({
      directory: dataDirectory, tools: context.tools,
      systemPrompt: context.systemPrompt, telegram, reminders: context.reminders,
    });
    console.log("Общий процесс агента готов. Telegram: " + (telegram ? "подключён" : "отключён"));
    process.once("SIGINT", service.stop);
    process.once("SIGTERM", service.stop);
    await service.done;
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  } finally { context?.close(); }
}
