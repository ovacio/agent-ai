import { closeSync, openSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { dataDirectory, localSocketInfo, privateDirectory, privateFile, projectRoot, serviceSocket } from "./runtime-paths.ts";
import type { Task, PendingApproval, ApprovalEvent } from "./task-queue.ts";

class ServiceUnavailableError extends Error {
  constructor() { super("Общий процесс агента недоступен. Выполните bun run agent:serve."); }
}

export function createServiceClient() {
  const socket = serviceSocket();
  async function request<T>(path: string, body?: object): Promise<T> {
    const info = localSocketInfo(socket);
    if (!info) throw new ServiceUnavailableError();
    if (info.mode & 0o077) throw new Error("Сокет общего процесса агента должен иметь права 600.");
    let response: Response;
    try {
      response = await fetch("http://localhost" + path, {
        unix: socket,
        method: body === undefined ? "GET" : "POST",
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(5000), proxy: false, redirect: "error",
      });
    } catch { throw new ServiceUnavailableError(); }
    const data = await response.json();
    if (!response.ok) throw new Error(data?.error || "Подтверждение уже закрыто или истекло.");
    return data as T;
  }
  return {
    health: () => request<{ stopping: boolean }>("/health"),
    async ensureStarted() {
      try {
        const health = await request<{ stopping: boolean }>("/health");
        if (health.stopping) throw new Error("Общий процесс завершает текущую задачу. Дождитесь остановки.");
        return;
      } catch (error) {
        if (!(error instanceof ServiceUnavailableError)) throw error;
      }
      privateDirectory();
      const path = join(dataDirectory, "service.log");
      privateFile(path);
      const log = openSync(path, "a");
      const child = spawn(process.execPath, [join(projectRoot, "src/service.ts")], {
        cwd: projectRoot, env: { ...process.env }, detached: true, stdio: ["ignore", log, log],
      });
      child.on("error", () => {});
      child.unref();
      closeSync(log);
      for (let attempt = 0; attempt < 150; attempt++) {
        await Bun.sleep(200);
        try {
          const health = await request<{ stopping: boolean }>("/health");
          if (health.stopping) throw new Error("Общий процесс завершает текущую задачу. Дождитесь остановки.");
          return;
        } catch (error) {
          if (!(error instanceof ServiceUnavailableError)) throw error;
        }
      }
      throw new Error("Общий процесс не запустился. Проверьте " + path + " и bun run agent:serve.");
    },
    tasks: () => request<Task[]>("/tasks"),
    task: (id: string) => request<{ task: Task; events: { id: number; text: string }[] }>("/tasks/" + id),
    approvals: () => request<PendingApproval[]>("/approvals"),
    approvalEvents: (after?: number) => request<{ cursor: number; events: ApprovalEvent[] }>("/approval-events" + (after === undefined ? "" : "?after=" + after)),
    decide: (id: string, accepted: boolean) => request("/approvals/" + id, { accepted }),
    submit: (question: string, kind: "ask" | "reset" = "ask", parentId?: string) =>
      request<Task>("/tasks", { id: crypto.randomUUID(), question, kind, parentId }),
    stop: () => request("/shutdown", {}),
  };
}
