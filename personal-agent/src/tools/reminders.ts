import type { Reminders } from "../integrations/reminders.ts";
import type { Tool } from "./types.ts";
const text = { type: "string", maxLength: 500 };
const at = { type: "string", description: "Точный момент RFC3339 с UTC offset, например 2026-12-01T14:00:00+07:00. Уточни дату/время, если они неоднозначны." };
const id = { type: "string", description: "ID из reminders__list" };
export function reminderTools(store: Reminders): Tool[] {
  return [
    { name: "reminders__list", description: "Показать локальные напоминания и статусы pending/delivered/cancelled. Отдельны от Google Calendar.", parameters: { type: "object", properties: {}, additionalProperties: false }, run: async (args) => JSON.stringify(store.list(args)) },
    { name: "reminders__create", description: "После подтверждения создать одно напоминание в чате CLI. Появляется в открытом терминале; после простоя — при запуске. Не работает как push при закрытом CLI. Google Calendar не меняет.", parameters: { type: "object", properties: { text, at }, required: ["text", "at"], additionalProperties: false }, run: async (args) => JSON.stringify(await store.create(args)) },
    { name: "reminders__update", description: "После подтверждения изменить текст и время активного напоминания по точному id.", parameters: { type: "object", properties: { id, text, at }, required: ["id", "text", "at"], additionalProperties: false }, run: async (args) => JSON.stringify(await store.update(args)) },
    { name: "reminders__cancel", description: "После подтверждения отменить одно активное напоминание по точному id. Сначала прочитай список.", parameters: { type: "object", properties: { id }, required: ["id"], additionalProperties: false }, run: async (args) => JSON.stringify(await store.cancel(args)) },
  ];
}
