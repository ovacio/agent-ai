// Контракт двух разрешённых операций. URL, токены и approved сюда не входят.
export type CalendarRange = Readonly<{ start: string; end: string }>;
export type CalendarDraft = Readonly<CalendarRange & { title: string; location?: string; reminderMinutes?: number | null }>;
export type CalendarChanges = Readonly<Partial<CalendarRange> & { title?: string; location?: string | null; reminderMinutes?: number | null }>;
export type CalendarSnapshot = { event: CalendarEvent; etag: string; reminders: unknown };
export type CalendarEvent = Readonly<{
  id: string; title: string; start: string; end: string; allDay: boolean; location?: string;
  reminders?: { useDefault: boolean; overrides?: { method: "popup" | "email"; minutes: number }[] };
}>;
export type CalendarSchedule = { events: CalendarEvent[]; truncated: boolean; timeZone: string };
export interface CalendarConnector {
  readonly calendarId: string;
  readonly timeZone: string;
  listEvents(range: CalendarRange): Promise<CalendarSchedule>;
  createEvent(draft: CalendarDraft, id: string): Promise<CalendarEvent>;
  getEvent(id: string): Promise<CalendarSnapshot>;
  updateEvent(id: string, changes: CalendarChanges, etag: string): Promise<CalendarEvent>;
  deleteEvent(id: string, etag: string): Promise<void>;
}

export const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const controls = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
export function calendarText(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || controls.test(value)) {
    throw new Error("Календарь: некорректный текст или превышен лимит длины.");
  }
  return value;
}

export function calendarDate(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new Error("Календарь: неверная дата.");
  }
  return value;
}

// Только однозначные RFC3339 даты с секундой и UTC offset. Не «завтра в 5».
export function calendarTimestamp(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || value.endsWith("-00:00") || /[+-]14:(?!00)/.test(value)) {
    throw new Error("Календарь: укажите время в формате 2026-12-01T10:00:00+07:00 с часовым поясом.");
  }
  calendarDate(value.slice(0, 10));
  return value;
}

function range(input: Record<string, unknown>, days: number): CalendarRange {
  const start = calendarTimestamp(input.start), end = calendarTimestamp(input.end);
  const duration = Date.parse(end) - Date.parse(start);
  if (duration <= 0 || duration > days * 86400000) throw new Error(`Календарь: конец должен быть позже начала, интервал — не больше ${days} дней.`);
  return { start, end };
}
export function parseCalendarRange(input: unknown): CalendarRange {
  if (!record(input) || Object.keys(input).length !== 2 || !Object.hasOwn(input, "start") || !Object.hasOwn(input, "end")) {
    throw new Error("Календарь: чтение принимает только start и end.");
  }
  return Object.freeze(range(input, 31));
}
export function parseCalendarDraft(input: unknown): CalendarDraft {
  if (!record(input) || !["title", "start", "end"].every((key) => Object.hasOwn(input, key)) ||
      !Object.keys(input).every((key) => ["title", "start", "end", "location", "reminderMinutes"].includes(key))) {
    throw new Error("Календарь: создание принимает только title, start, end, location и reminderMinutes. approved не разрешает запись.");
  }
  return Object.freeze({ title: calendarText(input.title, 200), ...range(input, 7),
    ...(Object.hasOwn(input, "location") ? { location: calendarText(input.location, 300) } : {}),
    ...(Object.hasOwn(input, "reminderMinutes") ? { reminderMinutes: reminderMinutes(input.reminderMinutes) } : {}) });
}

export function reminderMinutes(value: unknown): number | null {
  if (value === null) return null;
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 40320) throw new Error("Напоминание: число минут от 0 до 40320 либо null для отключения.");
  return value as number;
}
export function calendarEventId(args: unknown): string {
  if (!record(args) || Object.keys(args).length !== 1 || typeof args.id !== "string" || !/^[A-Za-z0-9_-]{1,1024}$/.test(args.id)) {
    throw new Error("Календарь: требуется только id из результата чтения календаря.");
  }
  return args.id;
}
export function parseCalendarUpdate(args: unknown): { id: string; changes: CalendarChanges } {
  if (!record(args) || Object.keys(args).length !== 2 || !record(args.changes)) throw new Error("Календарь: нужны id и changes.");
  const id = calendarEventId({ id: args.id }), input = args.changes;
  if (!Object.keys(input).length || !Object.keys(input).every((key) => ["title", "start", "end", "location", "reminderMinutes"].includes(key))) throw new Error("Календарь: недопустимые поля changes.");
  if (Object.hasOwn(input, "start") !== Object.hasOwn(input, "end")) throw new Error("Календарь: при переносе нужны одновременно start и end.");
  return { id, changes: Object.freeze({
    ...(Object.hasOwn(input, "title") ? { title: calendarText(input.title, 200) } : {}),
    ...(Object.hasOwn(input, "start") ? range(input, 7) : {}),
    ...(Object.hasOwn(input, "location") ? { location: input.location === null ? null : calendarText(input.location, 300) } : {}),
    ...(Object.hasOwn(input, "reminderMinutes") ? { reminderMinutes: reminderMinutes(input.reminderMinutes) } : {}),
  }) };
}

export const googleReminder = (minutes?: number | null) => ({ useDefault: false,
  ...(typeof minutes === "number" ? { overrides: [{ method: "popup", minutes }] } : {}) });

function parseReminders(value: unknown): NonNullable<CalendarEvent["reminders"]> {
  if (!record(value) || typeof value.useDefault !== "boolean" || (value.overrides !== undefined && (!Array.isArray(value.overrides) || value.overrides.length > 5))) throw new Error("Календарь: некорректные уведомления в ответе API.");
  const overrides = (value.overrides ?? []) as unknown[];
  return { useDefault: value.useDefault, ...(overrides.length ? { overrides: overrides.map((item) => {
    if (!record(item) || (item.method !== "popup" && item.method !== "email") || typeof item.minutes !== "number") throw new Error("Календарь: некорректное уведомление.");
    return { method: item.method, minutes: reminderMinutes(item.minutes)! };
  }) } : {}) };
}

export function checkReminderResult(event: CalendarEvent, expected?: number | null) {
  if (JSON.stringify(event.reminders) !== JSON.stringify(googleReminder(expected))) throw new Error("Календарь: API не подтвердил запрошенное уведомление.");
}

export function calendarTimeZone(value: unknown): string {
  const zone = calendarText(value, 80);
  try { new Intl.DateTimeFormat("ru-RU", { timeZone: zone }).format(); }
  catch { throw new Error("Календарь: неизвестный часовой пояс IANA."); }
  return zone;
}

export function parseGoogleEvent(value: unknown): CalendarEvent {
  if (!record(value) || !record(value.start) || !record(value.end) || value.status === "cancelled") {
    throw new Error("Календарь: некорректный ответ API.");
  }
  const allDay = typeof value.start.date === "string";
  const start = allDay ? calendarDate(value.start.date) : calendarTimestamp(value.start.dateTime);
  const end = allDay ? calendarDate(value.end.date) : calendarTimestamp(value.end.dateTime);
  if (Date.parse(end) <= Date.parse(start)) throw new Error("Календарь: некорректный интервал API.");
  return { id: calendarText(value.id, 1024), title: value.summary ? calendarText(value.summary, 1000) : "Без названия",
    start, end, allDay, ...(value.location ? { location: calendarText(value.location, 1000) } : {}),
    ...(value.reminders !== undefined ? { reminders: parseReminders(value.reminders) } : {}) };
}
