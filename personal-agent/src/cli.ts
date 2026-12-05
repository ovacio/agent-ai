// Окно терминала, через которое вы общаетесь с агентом.

import { CliInput } from "./cli-input.ts";
import { prepareAgentContext } from "./agent-context.ts";
import { createServiceClient } from "./service-client.ts";
import { config } from "./config.ts";
import { findSkills } from "./tools/skills.ts";
import { SandboxFatalError } from "./security.ts";
import { reminderLabel, startReminderLoop } from "./integrations/reminders.ts";
import type { PendingApproval } from "./task-queue.ts";
import { formatApproval } from "./approval-format.ts";
import { confirmSharedApproval } from "./interfaces/shared-approval.ts";

// Цвета в терминале
const terminalText = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
  (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
const gray = (text: string) => "\x1b[90m" + terminalText(text) + "\x1b[0m";
const cyan = (text: string) => "\x1b[96m" + terminalText(text) + "\x1b[0m";
const red = (text: string) => "\x1b[91m" + terminalText(text) + "\x1b[0m";
const orange = (text: string) => "\x1b[38;5;208m" + terminalText(text) + "\x1b[0m";

const mcpMessages: string[] = [];
let context;
try { context = await prepareAgentContext((text) => mcpMessages.push(text)); }
catch (error) { console.error((error as Error).message); process.exit(1); }
const service = createServiceClient();
const { personalCalendar, externalCalendar, reminders } = context;

const banner = [
  ` ██▓███  ▓█████  ██▀███    ██████  ▒█████   ███▄    █  ▄▄▄       ██▓        ▄▄▄        ▄████ ▓█████  ███▄    █ ▄▄▄█████▓
▓██░  ██▒▓█   ▀ ▓██ ▒ ██▒▒██    ▒ ▒██▒  ██▒ ██ ▀█   █ ▒████▄    ▓██▒       ▒████▄     ██▒ ▀█▒▓█   ▀  ██ ▀█   █ ▓  ██▒ ▓▒
▓██░ ██▓▒▒███   ▓██ ░▄█ ▒░ ▓██▄   ▒██░  ██▒▓██  ▀█ ██▒▒██  ▀█▄  ▒██░       ▒██  ▀█▄  ▒██░▄▄▄░▒███   ▓██  ▀█ ██▒▒ ▓██░ ▒░
▒██▄█▓▒ ▒▒▓█  ▄ ▒██▀▀█▄    ▒   ██▒▒██   ██░▓██▒  ▐▌██▒░██▄▄▄▄██ ▒██░       ░██▄▄▄▄██ ░▓█  ██▓▒▓█  ▄ ▓██▒  ▐▌██▒░ ▓██▓ ░ 
▒██▒ ░  ░░▒████▒░██▓ ▒██▒▒██████▒▒░ ████▓▒░▒██░   ▓██░ ▓█   ▓██▒░██████▒    ▓█   ▓██▒░▒▓███▀▒░▒████▒▒██░   ▓██░  ▒██▒ ░ 
▒▓▒░ ░  ░░░ ▒░ ░░ ▒▓ ░▒▓░▒ ▒▓▒ ▒ ░░ ▒░▒░▒░ ░ ▒░   ▒ ▒  ▒▒   ▓▒█░░ ▒░▓  ░    ▒▒   ▓▒█░ ░▒   ▒ ░░ ▒░ ░░ ▒░   ▒ ▒   ▒ ░░   
░▒ ░      ░ ░  ░  ░▒ ░ ▒░░ ░▒  ░ ░  ░ ▒ ▒░ ░ ░░   ░ ▒░  ▒   ▒▒ ░░ ░ ▒  ░     ▒   ▒▒ ░  ░   ░  ░ ░  ░░ ░░   ░ ▒░    ░    
░░          ░     ░░   ░ ░  ░  ░  ░ ░ ░ ▒     ░   ░ ░   ░   ▒     ░ ░        ░   ▒   ░ ░   ░    ░      ░   ░ ░   ░      
            ░  ░   ░           ░      ░ ░           ░       ░  ░    ░  ░         ░  ░      ░    ░  ░         ░          
                                                                                                                        `,
  "модель: " + config.model,
  "папка: " + config.workspace,
  "песочница: отдельная ВМ agent-sandbox · сеть отключена · UID 10001",
  "/skills — навыки · /reminders — напоминания · /reset — заново · /exit — выйти",
  "/tasks · /task ID · /continue ID текст · /approvals · /approve ID",
  "Вставка: Enter отправляет весь текст · /paste … /send — многострочный ввод",
];

process.stdout.write("\x1b[2J\x1b[3J\x1b[H");

// Размер окна терминала (если узнать не удалось — берём 80 на 24)
const width = process.stdout.columns || 80;
const height = process.stdout.rows || 24;

// Ширина самой длинной строки заставки
const bannerWidth = Math.max(...banner.map((line) => line.length));

// Отступы: сверху и слева, чтобы заставка оказалась посередине
const topPadding = Math.max(0, Math.floor((height - banner.length) / 2) - 2);
const leftPadding = Math.max(0, Math.floor((width - bannerWidth) / 2));

console.log("\n".repeat(topPadding));
for (const [i, line] of banner.entries()) {
  const color = i < 3 ? cyan : gray; // рамка голубая, остальное серое
  console.log(" ".repeat(leftPadding) + color(line));
}

for (const message of mcpMessages) {
  console.log("  " + gray(message));
}

console.log(gray(personalCalendar ? "  Google Calendar: подключён · изменения после подтверждения · " + personalCalendar.calendarInfo.timeZone : "  Google Calendar: не подключён (см. notes/google-calendar-guide.md)"));
console.log(gray(externalCalendar ? "  ТГУ inTime: подключён · только чтение · Asia/Tomsk · " + (externalCalendar.externalCalendarInfo.groupName ? "ваша группа: " + externalCalendar.externalCalendarInfo.groupName : "личная группа ещё не указана — спрошу при запросе расписания") : "  ТГУ inTime: не подключён (нет external-calendar.json)"));
console.log(gray("  Новые напоминания: " + (reminders.delivery === "telegram" ? "Telegram владельца · нужен работающий agent:serve" : "терминал · Telegram не настроен")));

console.log("");

const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const input = new CliInput(process.stdin, process.stdout, interactive);
const stopReminders = startReminderLoop(reminders, (reminder) => {
  input.showNotification(orange("⏰ Напоминание: " + reminder.text) +
    gray("\n  На: " + reminderLabel(reminder)));
}, () => input.canShowNotification,
  () => input.showNotification(red("Очередь напоминаний недоступна. Проверьте .local и перезапустите CLI.")));
const confirm = async (approval: PendingApproval) => {
  console.log(orange(formatApproval(approval)));
  try {
    if (await confirmSharedApproval(input, approval.id, service) === "remote") {
      console.log(gray("Запрос уже обработан в другом интерфейсе или истёк; ввод в терминале больше не нужен."));
    }
  }
  catch (error) { console.log(gray((error as Error).message)); }
};

// Решения Telegram видны и в простаивающем CLI. Не мешаем вставке текста/подтверждению.
let approvalCursor: number | undefined;
let checkingApprovals = false;
const shownEvents = new Set<number>();
const approvalNotifications = setInterval(async () => {
  if (checkingApprovals || !input.canShowNotification) return;
  checkingApprovals = true;
  try {
    const page = await service.approvalEvents(approvalCursor);
    if (input.canShowNotification) {
      for (const event of page.events) {
        if (!shownEvents.has(event.id)) input.showNotification(gray(event.text));
      }
      approvalCursor = page.cursor;
      for (const id of shownEvents) if (id <= page.cursor) shownEvents.delete(id);
    }
  } catch { /* Общий процесс может ещё не работать; он запускается при первом запросе. */ }
  finally { checkingApprovals = false; }
}, 500);

const waitForTask = async (id: string) => {
  let lastEvent = 0;
  const shown = new Set<string>();
  console.log(gray("Задача: " + id));
  while (!input.isClosed || !interactive) {
    const { task, events } = await service.task(id);
    for (const event of events.filter(({ id }) => id > lastEvent)) {
      console.log(gray("  " + event.text));
      shownEvents.add(event.id);
      lastEvent = event.id;
    }
    if (["completed", "failed", "interrupted"].includes(task.status)) {
      console.log("\n" + cyan("агент › ") + terminalText(task.result || "") + "\n");
      return;
    }
    // Подтверждение задачи из Telegram может разблокировать общую очередь.
    for (const approval of await service.approvals()) {
      if (!shown.has(approval.id)) {
        shown.add(approval.id);
        await confirm(approval);
      }
    }
    await Bun.sleep(250);
  }
};

try {
  while (true) {
    const line = await input.nextMessage();
    if (line === undefined) break;
    const text = line.trim();

    if (!input.literalMessage && text === "/skills") {
      const skills = await findSkills();
      const skillsNames = skills.map((skill) => skill.name);
      console.log(orange(skillsNames.join("\n")) || gray("Навыков нет"));
      continue;
    }

    if (!input.literalMessage && text === "/exit") break;

    if (text !== "") {
      try {
        if (!input.literalMessage && text === "/reminders") {
          const result = reminders.list();
          for (const reminder of result.reminders) {
            const status = { pending: "ожидает", queued: "в очереди отправки", delivered: "доставлено", cancelled: "отменено" }[reminder.deliveryStatus];
            console.log(gray(reminder.id + " · " + status + " · " + (reminder.delivery === "telegram" ? "Telegram" : "терминал") + " · " +
              reminderLabel(reminder) + " · " + reminder.text));
          }
          if (!result.reminders.length) console.log(gray("Напоминаний пока нет."));
          if (result.truncated) console.log(gray("Показаны первые 100 записей."));
          continue;
        }
        await service.ensureStarted();
        if (!input.literalMessage && text === "/tasks") {
          for (const task of await service.tasks()) {
            console.log(gray(task.id + " · " + task.status + " · " + task.question.slice(0, 80)));
          }
          continue;
        }
        if (!input.literalMessage && text === "/approvals") {
          const approvals = await service.approvals();
          for (const approval of approvals) {
            console.log(gray(approval.id + " · задача " + approval.task_id + " · " + approval.action));
            console.log(terminalText(formatApproval(approval)));
          }
          if (!approvals.length) console.log(gray("Ожидающих подтверждений нет."));
          continue;
        }
        const approve = !input.literalMessage && /^\/approve\s+([a-f0-9-]{36})$/.exec(text);
        if (approve) {
          const approval = (await service.approvals()).find(({ id }) => id === approve[1]);
          if (approval) await confirm(approval);
          else console.log(gray("Подтверждение не найдено или уже закрыто."));
          continue;
        }
        const view = !input.literalMessage && /^\/task\s+([a-f0-9-]{36})$/.exec(text);
        if (view) {
          const { task } = await service.task(view[1]);
          console.log(gray(task.id + " · " + task.status));
          console.log(terminalText(task.result || task.question));
          continue;
        }
        const continuation = !input.literalMessage && /^\/continue\s+([a-f0-9-]{36})\s+([\s\S]+)$/.exec(text);
        const task = await service.submit(continuation ? continuation[2] : text,
          !input.literalMessage && text === "/reset" ? "reset" : "ask",
          continuation ? continuation[1] : undefined);
        await waitForTask(task.id);
      } catch (error) {
        console.log(red("Ошибка: " + (error as Error).message) + "\n");
        if (error instanceof SandboxFatalError) {
          process.exitCode = 1;
          break;
        }
      }
    }
  }
} finally {
  stopReminders();
  clearInterval(approvalNotifications);
  input.close();
  context.close();
}
console.log(gray("Пока!"));
