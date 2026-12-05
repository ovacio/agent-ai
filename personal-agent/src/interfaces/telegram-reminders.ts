import { reminderLabel, type Reminders } from "../integrations/reminders.ts";
import type { Outgoing, TaskQueue } from "../task-queue.ts";

export function createTelegramReminderDelivery(store: Reminders, queue: TaskQueue, owner: number) {
  const identity = (item: Outgoing) => /^reminder:([a-f0-9-]{36}):(\d+):0$/.exec(item.unique_key);
  return {
    pump() {
      return store.queueTelegramDue((reminder) => queue.outgoing(
        `reminder:${reminder.id}:${reminder.version}`, owner,
        "⏰ Напоминание\n\n" + reminder.text + "\n\nНа: " + reminderLabel(reminder),
      ));
    },
    shouldSend(item: Outgoing) {
      const match = identity(item);
      return !match || store.telegramPending(match[1], Number(match[2]));
    },
    delivered(item: Outgoing) {
      const match = identity(item);
      if (match) store.telegramDelivered(match[1], Number(match[2]));
    },
  };
}
