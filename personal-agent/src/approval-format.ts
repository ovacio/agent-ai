import type { Approval } from "./security.ts";

type Fields = Record<string, any>;
const object = (value: unknown): value is Fields => Boolean(value && typeof value === "object" && !Array.isArray(value));
const only = (value: Fields, keys: string[]) => Object.keys(value).every((key) => keys.includes(key));
const label = (value: unknown) => JSON.stringify(String(value ?? ""));
function moment(value: string, zone: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Intl.DateTimeFormat("ru-RU", { dateStyle: "long", timeZone: "UTC" }).format(new Date(value)) + " (весь день)";
  }
  return new Intl.DateTimeFormat("ru-RU", {
    dateStyle: "long", timeStyle: "short", hourCycle: "h23", timeZone: zone,
  }).format(new Date(value));
}
const range = (event: Fields, zone: string) => moment(event.start, zone) + " — " + moment(event.end, zone);
const destination = (delivery: unknown) => delivery === "telegram" ? "Telegram владельца" : delivery === "cli" ? "открытый терминал" : String(delivery);

// Оформляется доверенный снимок операции; сами аргументы и проверка согласия не меняются.
// Неизвестные операции/поля показываются целиком, чтобы ничего не одобрять вслепую.
export function formatApproval(request: Approval): string {
  const fallback = () => request.action + "\n\n" + request.details;
  try {
    const data: unknown = JSON.parse(request.details);
    if (!object(data)) return fallback();
    const operation = request.action.split(" — ")[0];
    const zone = data.timeZone || data.before?.timeZone || "Asia/Tomsk";
    const calendar = "Календарь: " + (data.calendar === "primary" ? "личный Google Calendar" : label(data.calendar));
    if (operation === "calendar.update_event" && object(data.before) && object(data.changes) &&
        only(data, ["calendar", "timeZone", "before", "currentReminders", "changes"]) &&
        only(data.changes, ["title", "start", "end", "location", "reminderMinutes"])) {
      const before = data.before, changes = data.changes;
      const lines = ["✏️ Изменить событие", label(before.title), calendar, "Часовой пояс: " + zone];
      if ("start" in changes || "end" in changes) {
        lines.push("Было: " + range(before, zone), "Станет: " + range({ ...before, ...changes }, zone));
      } else lines.push("Когда: " + range(before, zone));
      if ("title" in changes) lines.push("Новое название: " + label(changes.title));
      if ("location" in changes) lines.push("Новое место: " + (changes.location ? label(changes.location) : "убрать"));
      if ("reminderMinutes" in changes) lines.push("Уведомление Google: " + (changes.reminderMinutes === null ? "выключить" : "за " + changes.reminderMinutes + " мин."));
      return lines.join("\n");
    }
    if (operation === "calendar.create_event" && only(data, ["calendar", "timeZone", "title", "start", "end", "localStart", "localEnd", "location", "guests", "reminders"])) {
      return ["📅 Создать событие", label(data.title), calendar, "Когда: " + range(data, zone),
        "Часовой пояс: " + zone, ...(data.location ? ["Место: " + label(data.location)] : []),
        "Гости: " + data.guests, "Уведомление: " + data.reminders].join("\n");
    }
    if (operation === "calendar.delete_event" && object(data.event) && only(data, ["calendar", "timeZone", "event"])) {
      return ["🗑 Удалить событие", label(data.event.title), calendar, "Когда: " + range(data.event, zone),
        "Часовой пояс: " + zone, "Событие будет удалено из Google Calendar."].join("\n");
    }
    if (operation === "reminders.create" && only(data, ["text", "at", "timeZone", "localTime", "delivery"])) {
      return ["⏰ Создать напоминание", label(data.text), "Когда: " + moment(data.at, zone),
        "Часовой пояс: " + zone, "Куда: " + destination(data.delivery)].join("\n");
    }
    if (operation === "reminders.update" && object(data.before) && object(data.after) && only(data, ["before", "after", "localTime"]) && only(data.after, ["text", "at", "timeZone"])) {
      return ["✏️ Изменить напоминание", "Было: " + label(data.before.text) + " · " + moment(data.before.at, data.before.timeZone),
        "Станет: " + label(data.after.text) + " · " + moment(data.after.at, data.after.timeZone),
        "Часовой пояс: " + data.after.timeZone, "Куда: " + destination(data.before.delivery)].join("\n");
    }
    if (operation === "reminders.cancel" && only(data, ["id", "text", "at", "timeZone", "status", "version", "delivery", "deliveryStatus"])) {
      return ["🗑 Отменить напоминание", label(data.text), "Когда: " + moment(data.at, zone),
        "Часовой пояс: " + zone, "Куда: " + destination(data.delivery)].join("\n");
    }
    return fallback();
  } catch { return fallback(); }
}
