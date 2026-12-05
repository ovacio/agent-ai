import { Database } from "bun:sqlite";
import { join } from "node:path";
import { privateDirectory, privateFile } from "./runtime-paths.ts";
import type { Approval } from "./security.ts";

export type Channel = "cli" | "telegram";
export type TaskStatus = "queued" | "running" | "waiting_approval" | "completed" | "failed" | "interrupted";
export type Task = {
  id: string; channel: Channel; kind: "ask" | "reset"; question: string; parent_id: string | null;
  status: TaskStatus; result: string | null; created_at: string; updated_at: string;
};
export type PendingApproval = Approval & { id: string; task_id: string; expires_at: number; decision: number | null };
export type Outgoing = { id: number; payload: string; chat_id: number; attempts: number };

export function splitMessage(text: string): string[] {
  const parts: string[] = [];
  while (text.length > 3500) {
    let end = 3500;
    if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    parts.push(text.slice(0, end));
    text = text.slice(end);
  }
  return [...parts, text || "(пустой ответ)"];
}

export function openTaskQueue(directory: string) {
  privateDirectory(directory);
  const path = join(directory, "tasks.sqlite");
  privateFile(path);
  const db = new Database(path, { strict: true });
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS tasks(
      id TEXT PRIMARY KEY, channel TEXT NOT NULL, kind TEXT NOT NULL, question TEXT NOT NULL,
      parent_id TEXT REFERENCES tasks(id), status TEXT NOT NULL, result TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_events(
      id INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), text TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS approvals(
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), action TEXT NOT NULL,
      details TEXT NOT NULL, expires_at INTEGER NOT NULL, decision INTEGER
    );
    CREATE TABLE IF NOT EXISTS runtime_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS telegram_updates(scope TEXT NOT NULL, id INTEGER NOT NULL, PRIMARY KEY(scope,id));
    CREATE TABLE IF NOT EXISTS outbox(
      id INTEGER PRIMARY KEY, unique_key TEXT UNIQUE NOT NULL, chat_id INTEGER NOT NULL,
      payload TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS task_status ON tasks(status);
  `);

  const get = (id: string) => db.query<Task, [string]>("SELECT * FROM tasks WHERE id=?").get(id);
  const state = (key: string) => db.query<{ value: string }, [string]>("SELECT value FROM runtime_state WHERE key=?").get(key)?.value;
  const putState = (key: string, value: string) => db.run(
    "INSERT INTO runtime_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, value],
  );
  const outgoing = (key: string, chat: number, text: string, replyMarkup?: object) => {
    for (const [index, part] of splitMessage(text).entries()) {
      db.run("INSERT OR IGNORE INTO outbox(unique_key,chat_id,payload) VALUES(?,?,?)",
        [key + ":" + index, chat, JSON.stringify({ text: part, ...(replyMarkup && index === 0 ? { reply_markup: replyMarkup } : {}) })]);
    }
  };
  const enqueue = (input: { id: string; channel: Channel; kind?: "ask" | "reset"; question: string; parentId?: string }) => {
    if (!/^[a-f0-9-]{36}$/.test(input.id) || !["cli", "telegram"].includes(input.channel) ||
        !["ask", "reset"].includes(input.kind || "ask") || typeof input.question !== "string" ||
        !input.question.trim() || Buffer.byteLength(input.question) > 65536) throw new Error("Некорректная задача.");
    const existing = get(input.id);
    if (existing) {
      if (existing.question !== input.question || existing.channel !== input.channel ||
          existing.kind !== (input.kind || "ask") || existing.parent_id !== (input.parentId || null)) {
        throw new Error("ID уже принадлежит другой задаче.");
      }
      return existing;
    }
    if (input.parentId && !get(input.parentId)) throw new Error("Исходная задача не найдена.");
    const now = new Date().toISOString();
    db.run("INSERT INTO tasks(id,channel,kind,question,parent_id,status,created_at,updated_at) VALUES(?,?,?,?,?,'queued',?,?)",
      [input.id, input.channel, input.kind || "ask", input.question, input.parentId || null, now, now]);
    return get(input.id)!;
  };
  const finish = db.transaction((id: string, status: TaskStatus, result: string, owner?: number) => {
    db.run("UPDATE tasks SET status=?,result=?,updated_at=? WHERE id=?",
      [status, result, new Date().toISOString(), id]);
    db.run("UPDATE approvals SET decision=0 WHERE task_id=? AND decision IS NULL", [id]);
    if (owner && get(id)?.channel === "telegram") outgoing("result:" + id, owner, "Задача " + id + "\n" + result);
  });
  const decide = (id: string, accepted: boolean) => db.run(
    `UPDATE approvals SET decision=? WHERE id=? AND decision IS NULL AND expires_at>?
     AND task_id IN (SELECT id FROM tasks WHERE status='waiting_approval')`,
    [accepted ? 1 : 0, id, Date.now()],
  ).changes === 1;

  return {
    get, state, putState, outgoing, finish, decide,
    enqueue: db.transaction(enqueue),
    list: () => db.query<Task, []>("SELECT * FROM tasks ORDER BY rowid DESC LIMIT 20").all(),
    claim: () => db.transaction(() => {
      if (db.query("SELECT id FROM tasks WHERE status IN ('running','waiting_approval') LIMIT 1").get()) return null;
      const task = db.query<Task, []>("SELECT * FROM tasks WHERE status='queued' ORDER BY rowid LIMIT 1").get();
      if (task) db.run("UPDATE tasks SET status='running',updated_at=? WHERE id=?", [new Date().toISOString(), task.id]);
      return task;
    }).immediate(),
    unfinished: () => db.query<Task, []>("SELECT * FROM tasks WHERE status IN ('running','waiting_approval')").all(),
    event(id: string, text: string) {
      db.run("INSERT INTO task_events(task_id,text) VALUES(?,?)", [id, text]);
    },
    events: (id: string) => db.query<{ id: number; text: string }, [string]>(
      "SELECT id,text FROM task_events WHERE task_id=? ORDER BY id",
    ).all(id),
    pendingApprovals: () => db.query<PendingApproval, [number]>(
      "SELECT * FROM approvals WHERE decision IS NULL AND expires_at>? ORDER BY rowid",
    ).all(Date.now()),
    approval: (id: string) => db.query<PendingApproval, [string]>("SELECT * FROM approvals WHERE id=?").get(id),
    requestApproval(taskId: string, request: Approval, owner?: number) {
      return db.transaction(() => {
        const id = crypto.randomUUID();
        const expires = Date.now() + 5 * 60 * 1000;
        db.run("INSERT INTO approvals(id,task_id,action,details,expires_at) VALUES(?,?,?,?,?)",
          [id, taskId, request.action, request.details, expires]);
        db.run("UPDATE tasks SET status='waiting_approval' WHERE id=?", [taskId]);
        if (owner) outgoing("approval:" + id, owner,
          "Подтверждение для задачи " + taskId + "\n" + request.action + "\n" + request.details +
          "\nДействует 5 минут. Подробности также доступны в CLI через /approve " + id,
          { inline_keyboard: [[{ text: "Разрешить", callback_data: "yes:" + id }, { text: "Отклонить", callback_data: "no:" + id }]] });
        return id;
      })();
    },
    resume(id: string) { db.run("UPDATE tasks SET status='running' WHERE id=? AND status='waiting_approval'", [id]); },
    acceptTelegram: db.transaction((updateId: number, next: () => void, scope = "default") => {
      if (!Number.isSafeInteger(updateId) || updateId < 0) throw new Error("Некорректный update_id.");
      if (!db.query("SELECT id FROM telegram_updates WHERE scope=? AND id=?").get(scope, updateId)) {
        next();
        db.run("INSERT INTO telegram_updates(scope,id) VALUES(?,?)", [scope, updateId]);
      }
      const offset = Math.max(Number(state("telegram.offset:" + scope) || 0), updateId + 1);
      putState("telegram.offset:" + scope, String(offset));
    }),
    nextOutgoing: () => db.query<Outgoing, [number]>(
      "SELECT id,payload,chat_id,attempts FROM outbox WHERE delivered=0 AND next_at<=? ORDER BY id LIMIT 1",
    ).get(Date.now()),
    delivered(id: number) { db.run("UPDATE outbox SET delivered=1 WHERE id=?", [id]); },
    deliveryFailed(id: number, delay: number) {
      db.run("UPDATE outbox SET attempts=attempts+1,next_at=? WHERE id=?", [Date.now() + delay, id]);
    },
    acquireRuntime(instance: string) {
      db.transaction(() => {
        const previous = state("runtime");
        if (previous) {
          const running = JSON.parse(previous) as { pid: number };
          let alive = true;
          try { process.kill(running.pid, 0); }
          catch (error) { alive = (error as NodeJS.ErrnoException).code !== "ESRCH"; }
          if (alive) throw new Error("Общий процесс агента уже запущен.");
        }
        putState("runtime", JSON.stringify({ pid: process.pid, instance }));
      }).immediate();
    },
    releaseRuntime(instance: string) {
      db.run("DELETE FROM runtime_state WHERE key='runtime' AND json_extract(value,'$.instance')=?", [instance]);
    },
    close: () => db.close(),
  };
}
export type TaskQueue = ReturnType<typeof openTaskQueue>;
