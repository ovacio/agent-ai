import { Database } from "bun:sqlite";
import { constants, closeSync, existsSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { calendarText, calendarTimestamp, calendarTimeZone, record } from "./calendar.ts";
import { requireApproval } from "../security.ts";

export type Reminder = {
  id: string; text: string; at: string; timeZone: string;
  status: "pending" | "delivered" | "cancelled"; version: number;
  delivery: "cli" | "telegram"; deliveryStatus: "pending" | "queued" | "delivered" | "cancelled";
};
const columns = "id,text,at,timeZone,status,version,delivery,CASE WHEN status='pending' AND queued=1 THEN 'queued' ELSE status END AS deliveryStatus";
const exact = (input: unknown, keys: string[]): input is Record<string, unknown> => record(input) && Object.keys(input).length === keys.length && keys.every((key) => Object.hasOwn(input, key));
const reminderId = (args: unknown) => {
  if (!exact(args, ["id"]) || typeof args.id !== "string" || !/^[a-f0-9-]{36}$/.test(args.id)) throw new Error("Напоминание: нужен только id из списка.");
  return args.id;
};
export function reminderLabel(reminder: Pick<Reminder, "at" | "timeZone">): string {
  return new Intl.DateTimeFormat("ru-RU", { timeZone: reminder.timeZone, dateStyle: "full", timeStyle: "long", hourCycle: "h23" }).format(new Date(reminder.at));
}

export class Reminders {
  #db: Database;
  #zone: string;
  #now: () => number;
  constructor(root = process.cwd(), timeZone = "Asia/Tomsk", now = Date.now, readonly delivery: "cli" | "telegram" = "cli") {
    this.#zone = calendarTimeZone(timeZone); this.#now = now;
    const directory = join(root, ".local");
    if (!existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
    const dir = lstatSync(directory);
    if (!dir.isDirectory() || dir.isSymbolicLink() || (process.platform !== "win32" && ((dir.mode & 0o077) !== 0 || dir.uid !== process.getuid!()))) throw new Error("Напоминания: .local должен быть личным каталогом с правами 700.");
    const path = join(directory, "reminders.sqlite");
    if (!existsSync(path)) closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
    for (const candidate of [path, path + "-journal", path + "-wal", path + "-shm"]) {
      if (!existsSync(candidate)) continue;
      const stat = lstatSync(candidate);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid!()))) throw new Error("Напоминания: небезопасный файл базы; нужны права 600 и отсутствие ссылок.");
    }
    this.#db = new Database(path, { strict: true });
    this.#db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS reminders (id TEXT PRIMARY KEY, text TEXT NOT NULL, at TEXT NOT NULL, timeZone TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','delivered','cancelled')), version INTEGER NOT NULL DEFAULT 1);
      CREATE INDEX IF NOT EXISTS reminders_due ON reminders(status, at);`);
    this.#db.transaction(() => {
      const fields = this.#db.query<{ name: string }, []>("PRAGMA table_info(reminders)").all();
      // Старые напоминания остаются в CLI: первоначальное согласие было именно на этот канал.
      if (!fields.some((field) => field.name === "delivery")) this.#db.exec("ALTER TABLE reminders ADD COLUMN delivery TEXT NOT NULL DEFAULT 'cli' CHECK(delivery IN ('cli','telegram'))");
      if (!fields.some((field) => field.name === "queued")) this.#db.exec("ALTER TABLE reminders ADD COLUMN queued INTEGER NOT NULL DEFAULT 0 CHECK(queued IN (0,1))");
    }).immediate();
  }
  close() { this.#db.close(); }
  #draft(args: unknown) {
    if (!exact(args, ["text", "at"])) throw new Error("Напоминание: допустимы только text и at. approved не разрешает запись.");
    const text = calendarText(args.text, 500), at = new Date(calendarTimestamp(args.at)).toISOString();
    const delta = Date.parse(at) - this.#now();
    if (delta <= 0 || delta > 366 * 86400000) throw new Error("Напоминание: время должно быть в будущем, не дальше 366 дней.");
    return Object.freeze({ text, at, timeZone: this.#zone });
  }
  #get(id: string): Reminder {
    const row = this.#db.query(`SELECT ${columns} FROM reminders WHERE id = ?`).get(id) as Reminder | null;
    if (!row || row.status !== "pending") throw new Error("Напоминание не найдено, уже показано или отменено.");
    return row;
  }
  list(args: unknown = {}) {
    if (!exact(args, [])) throw new Error("Список напоминаний не принимает аргументы.");
    const rows = this.#db.query(`SELECT ${columns} FROM reminders ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, at DESC LIMIT 101`).all() as Reminder[];
    return { reminders: rows.slice(0, 100), truncated: rows.length > 100 };
  }
  async create(args: unknown): Promise<Reminder> {
    const draft = this.#draft(args);
    await requireApproval("reminders.create — создать напоминание", { ...draft, localTime: reminderLabel(draft), delivery: this.delivery });
    if (Date.parse(draft.at) <= this.#now()) throw new Error("Время напоминания уже прошло во время подтверждения.");
    const row: Reminder = { id: crypto.randomUUID(), ...draft, status: "pending", version: 1, delivery: this.delivery, deliveryStatus: "pending" };
    this.#db.transaction(() => {
      const count = this.#db.query("SELECT count(*) AS n FROM reminders WHERE status = 'pending'").get() as { n: number };
      if (count.n >= 1000) throw new Error("Лимит: 1000 активных напоминаний.");
      this.#db.query("INSERT INTO reminders (id,text,at,timeZone,status,version,delivery) VALUES (?,?,?,?,?,?,?)").run(row.id,row.text,row.at,row.timeZone,row.status,row.version,row.delivery);
    }).immediate();
    return row;
  }
  async update(args: unknown): Promise<Reminder> {
    if (!exact(args, ["id", "text", "at"])) throw new Error("Изменение напоминания: нужны id, text и at.");
    const id = reminderId({ id: args.id }), draft = this.#draft({ text: args.text, at: args.at }), before = this.#get(id);
    await requireApproval("reminders.update — изменить напоминание", { before, after: draft, localTime: reminderLabel(draft) });
    if (Date.parse(draft.at) <= this.#now()) throw new Error("Время напоминания уже прошло во время подтверждения.");
    const result = this.#db.query("UPDATE reminders SET text=?, at=?, timeZone=?, queued=0, version=version+1 WHERE id=? AND version=? AND status='pending'").run(draft.text,draft.at,draft.timeZone,id,before.version);
    if (result.changes !== 1) throw new Error("Напоминание изменилось или уже доставлено. Прочитайте список заново.");
    return this.#get(id);
  }
  async cancel(args: unknown) {
    const id = reminderId(args), before = this.#get(id);
    await requireApproval("reminders.cancel — отменить напоминание", before);
    const result = this.#db.query("UPDATE reminders SET status='cancelled', version=version+1 WHERE id=? AND version=? AND status='pending'").run(id,before.version);
    if (result.changes !== 1) throw new Error("Напоминание изменилось или уже доставлено. Прочитайте список заново.");
    return { cancelled: true, id };
  }
  // Транзакция исключает одновременную выдачу в двух CLI. При аварии после печати,
  // но до commit возможен повтор: доставка как минимум один раз, не exactly-once.
  deliverDue(notify: (reminder: Reminder) => void): number {
    return this.#db.transaction(() => {
      const rows = this.#db.query(`SELECT ${columns} FROM reminders WHERE status='pending' AND delivery='cli' AND at<=? ORDER BY at LIMIT 20`).all(new Date(this.#now()).toISOString()) as Reminder[];
      for (const row of rows) {
        notify({ ...row });
        this.#db.query("UPDATE reminders SET status='delivered', version=version+1 WHERE id=?").run(row.id);
      }
      return rows.length;
    }).immediate();
  }
  // Сначала сохраняется исходящее сообщение в общей очереди, затем отметка queued.
  // При аварии между БД повторный enqueue с тем же ключом идемпотентен.
  queueTelegramDue(enqueue: (reminder: Reminder) => void): number {
    return this.#db.transaction(() => {
      const rows = this.#db.query(`SELECT ${columns} FROM reminders WHERE status='pending' AND delivery='telegram' AND queued=0 AND at<=? ORDER BY at LIMIT 20`).all(new Date(this.#now()).toISOString()) as Reminder[];
      for (const row of rows) {
        enqueue(row);
        this.#db.run("UPDATE reminders SET queued=1 WHERE id=? AND version=?", [row.id, row.version]);
      }
      return rows.length;
    }).immediate();
  }
  telegramPending(id: string, version: number): boolean {
    return Boolean(this.#db.query("SELECT id FROM reminders WHERE id=? AND version=? AND status='pending' AND delivery='telegram' AND at<=?").get(id, version, new Date(this.#now()).toISOString()));
  }
  telegramDelivered(id: string, version: number) {
    this.#db.run("UPDATE reminders SET status='delivered',version=version+1 WHERE id=? AND version=? AND status='pending' AND delivery='telegram'", [id, version]);
  }
}

export function startReminderLoop(store: Reminders, notify: (reminder: Reminder) => void, canNotify: () => boolean,
  onError: (error: unknown) => void, intervalMs = 1000): () => void {
  let failed = false;
  const timer = setInterval(() => {
    if (failed || !canNotify()) return;
    try { store.deliverDue(notify); }
    catch (error) { failed = true; onError(error); }
  }, intervalMs);
  return () => clearInterval(timer);
}
