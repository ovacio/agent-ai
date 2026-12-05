import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { openTaskQueue } from "./task-queue.ts";
import { TelegramApi, type TelegramUpdate } from "./interfaces/telegram.ts";
import { dataDirectory, privateDirectory, privateFile, projectRoot } from "./runtime-paths.ts";

const token = process.env.TELEGRAM_BOT_TOKEN || "";
if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) {
  console.error("Сохраните токен BotFather в .env как TELEGRAM_BOT_TOKEN.");
  process.exit(1);
}
const api = new TelegramApi(token);
const code = crypto.randomUUID().replaceAll("-", "");
const deadline = Date.now() + 5 * 60 * 1000;
const configPath = join(projectRoot, ".env");
console.log("Откройте личный чат со своим ботом и отправьте команду");
console.log("/start " + code);
console.log("Ожидание до 5 минут. После привязки перезапустите общий процесс агента.");
let offset = 0;
let paired = false;
try {
  while (Date.now() < deadline) {
    const updates = await api.call<TelegramUpdate[]>("getUpdates", {
      offset, timeout: 20, allowed_updates: ["message"],
    });
    for (const update of updates) {
      if (Date.now() >= deadline) break;
      offset = Math.max(offset, update.update_id + 1);
      const message = update.message;
      if (message?.text !== "/start " + code || message.chat?.type !== "private" ||
          !Number.isSafeInteger(message.from?.id) || message.from!.id <= 0 ||
          message.from!.is_bot || message.chat.id !== message.from!.id) continue;
      privateFile(configPath);
      const initial = readFileSync(configPath, "utf8");
      const lines = initial.split(/\r?\n/).filter((line) => !/^\s*(?:export\s+)?TELEGRAM_OWNER_ID\s*=/.test(line));
      privateDirectory();
      const queue = openTaskQueue(dataDirectory);
      try { queue.putState("telegram.offset:" + token.split(":")[0], String(offset)); }
      finally { queue.close(); }
      const temporary = join(dataDirectory, "pair-" + crypto.randomUUID() + ".env");
      writeFileSync(temporary, lines.join("\n").trimEnd() + "\nTELEGRAM_OWNER_ID=" + message.from!.id + "\n",
        { flag: "wx", mode: 0o600 });
      renameSync(temporary, configPath);
      console.log("Владелец привязан. TELEGRAM_OWNER_ID=" + message.from!.id);
      paired = true;
      break;
    }
    if (paired) break;
  }
  if (!paired) throw new Error("Время привязки истекло. Выполните команду заново.");
} catch (error) { console.error((error as Error).message); process.exitCode = 1; }
