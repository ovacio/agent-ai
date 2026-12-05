import { join } from "node:path";
import { createAgent } from "./agent.ts";
import { openMemory } from "./memory.ts";
import { SandboxFatalError, setApprovalHandler } from "./security.ts";
import type { TaskQueue } from "./task-queue.ts";
import type { Tool } from "./tools/types.ts";

export function createTaskWorker(queue: TaskQueue, directory: string, tools: Tool[], systemPrompt: string, options: {
  owner?: number; ensureReady?: () => Promise<unknown>; signal?: AbortSignal;
} = {}) {
  let halted = false;

  function recover() {
    const memory = openMemory(join(directory, "dialogue.sqlite"));
    try {
      for (const task of queue.unfinished()) {
        const archived = memory.getTurn(task.id);
        if (archived && task.kind === "ask") {
          queue.finish(task.id, "completed", archived.messages.at(-1)?.content || "", options.owner);
        } else {
          queue.finish(task.id, "interrupted",
            "Обработка прервана перезапуском. Результат отдельных действий может быть неизвестен. " +
            "Продолжите задачу через /continue " + task.id + " с указанием следующего шага.", options.owner);
        }
      }
    } finally { memory.close(); }
  }

  async function runNext() {
    if (halted || options.signal?.aborted) return false;
    const task = queue.claim();
    if (!task) return false;
    let memory;
    try {
      memory = openMemory(join(directory, "dialogue.sqlite"));
      const already = memory.getTurn(task.id);
      if (already && task.kind === "ask") {
        queue.finish(task.id, "completed", already.messages.at(-1)?.content || "", options.owner);
        return true;
      }
      setApprovalHandler(async (request) => {
        const id = queue.requestApproval(task.id, request, options.owner);
        while (!options.signal?.aborted) {
          const approval = queue.approval(id)!;
          if (approval.decision !== null || approval.expires_at <= Date.now()) {
            queue.decide(id, false, "system");
            queue.resume(task.id);
            return approval.decision === 1;
          }
          await Bun.sleep(100);
        }
        queue.decide(id, false, "system");
        queue.resume(task.id);
        return false;
      });
      const agent = createAgent(tools, systemPrompt, (text) => queue.event(task.id, text), options.ensureReady, memory);
      let result: string;
      if (task.kind === "reset") {
        agent.reset();
        result = "Начат новый диалог. Долговременная память сохранена.";
      } else {
        const parent = task.parent_id ? queue.get(task.parent_id) : null;
        const question = parent
          ? "Продолжи задачу " + parent.id + ".\nИсходный запрос: " + parent.question +
            "\nПредыдущий результат: " + (parent.result || parent.status) + "\nТекущий запрос: " + task.question
          : task.question;
        result = await agent.ask(question, task.id);
      }
      queue.finish(task.id, "completed", result, options.owner);
    } catch (error) {
      if (error instanceof SandboxFatalError) halted = true;
      queue.finish(task.id, "failed", (error as Error).message, options.owner);
    } finally {
      setApprovalHandler(async () => false);
      memory?.close();
    }
    return true;
  }

  return { recover, runNext, get halted() { return halted; } };
}
