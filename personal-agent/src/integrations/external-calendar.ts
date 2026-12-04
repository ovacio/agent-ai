import { calendarDate, calendarText, record } from "./calendar.ts";

export type ScheduleKind = "group" | "professor" | "audience";
export type DirectoryKind = ScheduleKind | "faculty" | "building";
export type ExternalRange = Readonly<{ dateFrom: string; dateTo: string; kind?: ScheduleKind; id?: string }>;
export type DirectoryQuery = Readonly<{ kind: DirectoryKind; query: string; scopeId?: string; offset?: number }>;
export type DirectoryMatch = { id: string; name: string; parentId?: string; parentName?: string };
export type DirectoryResult = { kind: DirectoryKind; query: string; matches: DirectoryMatch[]; total: number; nextOffset: number | null };
export type SavedGroup = Readonly<{ id: string; name: string; facultyId: string; facultyName: string }>;
export interface GroupProfile { read(): SavedGroup | undefined; save(group: SavedGroup): void }
export type ExternalCalendarInfo = Readonly<{ provider: "tsu-intime"; groupId?: string; groupName?: string; sourceUrl: string; timeZone: "Asia/Tomsk" }>;
export type ExternalEvent = Readonly<{
  id: string; title: string; start: string; end: string; allDay: false;
  lessonNumber: number; lessonType: string; professor?: string; location?: string;
  groups: { name: string; isSubgroup: boolean }[];
}>;
export type ExternalSchedule = Omit<ExternalCalendarInfo, "groupId"> & { groupId?: string } & ExternalRange & {
  groupName: string; subject: { kind: ScheduleKind; id: string; name: string }; events: ExternalEvent[]; truncated: boolean; fetchedAt: string;
  notice: string;
};
export interface ExternalCalendarConnector {
  readonly info: ExternalCalendarInfo;
  listEvents(range: ExternalRange): Promise<ExternalSchedule>;
  find(query: DirectoryQuery): Promise<DirectoryResult>;
  resolveGroup(id: string): Promise<SavedGroup>;
  saveGroup(group: SavedGroup): void;
}

// Обе даты включительно, по календарю Томска; никаких URL, groupId или approved.
export function parseExternalRange(args: unknown): ExternalRange {
  if (!record(args) || !Object.keys(args).every((key) => ["dateFrom", "dateTo", "kind", "id"].includes(key)) || !Object.hasOwn(args, "dateFrom") || !Object.hasOwn(args, "dateTo") ||
      Object.hasOwn(args, "kind") !== Object.hasOwn(args, "id") || (Object.hasOwn(args, "kind") && (!["group", "professor", "audience"].includes(args.kind as string) || !uuid(args.id)))) {
    throw new Error("Расписание ТГУ: нужны dateFrom/dateTo (YYYY-MM-DD) и при выборе другого расписания kind/id из поиска. URL и approved запрещены.");
  }
  const dateFrom = calendarDate(args.dateFrom), dateTo = calendarDate(args.dateTo);
  const days = (Date.parse(dateTo) - Date.parse(dateFrom)) / 86400000 + 1;
  if (days < 1 || days > 31) throw new Error("Расписание ТГУ: выберите от 1 до 31 дня включительно.");
  return Object.freeze({ dateFrom, dateTo, ...(Object.hasOwn(args, "kind") ? { kind: args.kind as ScheduleKind, id: args.id as string } : {}) });
}

export function parseDirectoryQuery(args: unknown): DirectoryQuery {
  if (!record(args) || !Object.keys(args).every((key) => ["kind", "query", "scopeId", "offset"].includes(key)) ||
      !["group", "professor", "audience", "faculty", "building"].includes(args.kind as string) ||
      (Object.hasOwn(args, "scopeId") && (!uuid(args.scopeId) || !["group", "audience"].includes(args.kind as string))) ||
      (Object.hasOwn(args, "offset") && (!Number.isSafeInteger(args.offset) || (args.offset as number) < 0 || (args.offset as number) > 50000))) throw new Error("Поиск ТГУ: нужны kind, query; необязательно scopeId (факультет/корпус) и offset.");
  return Object.freeze({ kind: args.kind as DirectoryKind, query: calendarText(args.query, 150).trim(),
    ...(Object.hasOwn(args, "scopeId") ? { scopeId: args.scopeId as string } : {}), ...(Object.hasOwn(args, "offset") ? { offset: args.offset as number } : {}) });
}

export type IntimeConfig = Readonly<{ provider: "tsu-intime"; facultyId?: string; groupId?: string }>;
export const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export function parseIntimeConfig(value: unknown): IntimeConfig {
  if (!record(value) || value.provider !== "tsu-intime" || !(Object.keys(value).length === 1 ||
      (Object.keys(value).length === 3 && uuid(value.facultyId) && uuid(value.groupId)))) {
    throw new Error("Расписание ТГУ: external-calendar.json должен содержать provider=tsu-intime. Личная группа сохраняется в профиле после выбора.");
  }
  // Старый формат принимается для обновления установки, но не назначает человеку группу.
  return Object.freeze({ provider: "tsu-intime" });
}
