// Доверенный шлюз внешних интеграций. Не является HTTP-прокси или LLM-шлюзом.
import { requireApproval, SandboxFatalError } from "../security.ts";
import { calendarEventId, parseCalendarUpdate, parseCalendarDraft, parseCalendarRange, type CalendarConnector } from "./calendar.ts";
import { GoogleHttpError } from "./google-http.ts";
import { parseDirectoryQuery, parseExternalRange, uuid, type ExternalCalendarConnector } from "./external-calendar.ts";
import { parseGithubArgs, type GithubConnector, type GithubOperation } from "./github.ts";
export const BROKER_OPERATION = "calendar.list_events" as const;
export type BrokerOperation = typeof BROKER_OPERATION;
export type BrokerGrant = Readonly<{ operation: BrokerOperation; exchange: (request: unknown, signal?: AbortSignal) => Promise<object> }>;

const object = (value: any): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value: unknown, keys: string[]): value is Record<string, any> =>
  object(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const denied = () => new Error("Брокер: операция или аргументы не разрешены");

function dateArgument(args: unknown): string {
  if (!exact(args, ["date"]) || typeof args.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(args.date) ||
      !Number.isFinite(Date.parse(args.date)) || new Date(args.date).toISOString().slice(0, 10) !== args.date) throw denied();
  return args.date;
}

export class IntegrationGateway {
  #origin = "";
  #token = "";
  #calendar?: CalendarConnector;
  #externalCalendar?: ExternalCalendarConnector;
  #github?: GithubConnector;
  #attempts = new Set<string>();
  constructor(calendar: { origin: string; token: string } | { calendar: CalendarConnector } | { externalCalendar: ExternalCalendarConnector } | { github: GithubConnector }) {
    if ("github" in calendar) { this.#github = calendar.github; return; }
    if ("externalCalendar" in calendar) { this.#externalCalendar = calendar.externalCalendar; return; }
    if ("calendar" in calendar) { this.#calendar = calendar.calendar; return; }
    const url = new URL(calendar.origin);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/" ||
        url.username || url.password || url.search || url.hash ||
        !/^[A-Za-z0-9_-]{16,256}$/.test(calendar.token)) throw new Error("Брокер: нужен локальный имитатор и отдельный токен коннектора");
    this.#origin = url.origin;
    this.#token = calendar.token;
  }

  get calendarInfo() {
    if (!this.#calendar) throw new Error("Личный календарь не подключён.");
    return Object.freeze({ calendarId: this.#calendar.calendarId, timeZone: this.#calendar.timeZone });
  }

  async listCalendarEvents(args: unknown) {
    const range = parseCalendarRange(args);
    if (!this.#calendar) throw new Error("Личный календарь не подключён.");
    return this.#calendar.listEvents(range);
  }

  async githubRead(operation: GithubOperation, input: unknown): Promise<object> {
    const args = parseGithubArgs(operation, input);
    if (!this.#github) throw new Error("GitHub не подключён.");
    return this.#github.execute(operation, args);
  }

  get externalCalendarInfo() {
    if (!this.#externalCalendar) throw new Error("Внешний календарь не подключён.");
    return this.#externalCalendar.info;
  }

  async listExternalCalendarEvents(args: unknown) {
    const range = parseExternalRange(args);
    if (!this.#externalCalendar) throw new Error("Внешний календарь не подключён.");
    return this.#externalCalendar.listEvents(range);
  }

  async findExternalCalendar(args: unknown) {
    const query = parseDirectoryQuery(args);
    if (!this.#externalCalendar) throw new Error("Внешний календарь не подключён.");
    return this.#externalCalendar.find(query);
  }

  async rememberExternalGroup(args: unknown) {
    if (!exact(args, ["id"]) || !uuid(args.id)) throw new Error("ТГУ: сохранение принимает только id группы из поиска. approved ничего не разрешает.");
    const id = args.id;
    if (!this.#externalCalendar) throw new Error("Внешний календарь не подключён.");
    const before = this.externalCalendarInfo.groupId;
    const group = await this.#externalCalendar.resolveGroup(id);
    if (before === id) return { remembered: true, unchanged: true, group };
    await requireApproval("tsu.remember_group — запомнить личную группу", { previousGroupId: before ?? null, group });
    if (this.externalCalendarInfo.groupId !== before) throw new Error("ТГУ: личная группа уже изменилась. Проверьте профиль и подтвердите заново.");
    this.#externalCalendar.saveGroup(group);
    return { remembered: true, group };
  }

  async createCalendarEvent(args: unknown) {
    const draft = parseCalendarDraft(args); // Собственная замороженная копия ДО await.
    const info = this.calendarInfo;
    const key = JSON.stringify({ ...draft, start: new Date(draft.start).toISOString(), end: new Date(draft.end).toISOString() });
    if (this.#attempts.has(key)) throw new Error("Эта операция уже отправлялась в текущем сеансе. Проверьте календарь; автоматический повтор запрещён.");
    const localTime = (time: string) => new Intl.DateTimeFormat("ru-RU", { timeZone: info.timeZone, dateStyle: "full", timeStyle: "long" }).format(new Date(time));
    await requireApproval("calendar.create_event — создать событие Google Calendar", {
      calendar: info.calendarId, timeZone: info.timeZone, title: draft.title,
      start: draft.start, end: draft.end, localStart: localTime(draft.start), localEnd: localTime(draft.end),
      ...(draft.location ? { location: draft.location } : {}), guests: "нет",
      reminders: typeof draft.reminderMinutes === "number" ? `Google: за ${draft.reminderMinutes} мин.` : "выключены",
    });
    if (this.#attempts.has(key)) throw new Error("Создание этого события уже выполняется.");
    this.#attempts.add(key);
    const id = crypto.randomUUID().replaceAll("-", "");
    try { return await this.#calendar!.createEvent(draft, id); }
    catch (error) {
      if (error instanceof SandboxFatalError) throw error;
      throw new Error("Создание события не подтверждено ответом Google. Исход может быть неизвестен; проверьте календарь перед новой попыткой. ID: " + id);
    }
  }

  async updateCalendarEvent(args: unknown) {
    const { id, changes } = parseCalendarUpdate(args);
    const info = this.calendarInfo;
    const before = await this.#calendar!.getEvent(id);
    if (before.event.allDay && changes.start) throw new Error("Перенос события на весь день в событие со временем не поддерживается.");
    await requireApproval("calendar.update_event — изменить событие", { calendar: info.calendarId, timeZone: info.timeZone,
      before: before.event, currentReminders: before.reminders, changes });
    try { return await this.#calendar!.updateEvent(id, changes, before.etag); }
    catch (error) { throw this.mutationError(error); }
  }

  async deleteCalendarEvent(args: unknown) {
    const id = calendarEventId(args), info = this.calendarInfo;
    const before = await this.#calendar!.getEvent(id);
    await requireApproval("calendar.delete_event — удалить событие", { calendar: info.calendarId, timeZone: info.timeZone, event: before.event });
    try { await this.#calendar!.deleteEvent(id, before.etag); return { deleted: true, id }; }
    catch (error) { throw this.mutationError(error); }
  }
  private mutationError(error: unknown) {
    if (error instanceof SandboxFatalError) return error;
    if (error instanceof GoogleHttpError && error.status === 412) return new Error("Событие изменилось после просмотра. Операция не выполнена; прочитайте актуальные данные и подтвердите заново.");
    return new Error("Google не подтвердил изменение/удаление. Исход может быть неизвестен; проверьте календарь. Автоматический повтор запрещён.");
  }

  // Создаётся ядром после проверки локальной политики и подтверждения (если нужно).
  // Замыкание привязано к одной операции, точным аргументам и одному исполнению.
  grant(operation: BrokerOperation, args: unknown): BrokerGrant {
    if (operation !== BROKER_OPERATION || !this.#origin) throw denied();
    const date = dateArgument(args);
    let used = false;
    return Object.freeze({ operation, exchange: async (request: unknown, signal?: AbortSignal) => {
      if (signal?.aborted || !exact(request, ["operation", "arguments"]) || request.operation !== operation ||
          dateArgument(request.arguments) !== date || used) throw denied();
      used = true;
      return this.listEvents(date, signal);
    } });
  }

  private async listEvents(date: string, signal?: AbortSignal): Promise<object> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      // Ни URL, ни метод, ни заголовки не принимаются от модели или MCP.
      const response = await fetch(this.#origin + "/calendar/events?date=" + date, {
        method: "GET", headers: { Authorization: "Bearer " + this.#token, Accept: "application/json" },
        redirect: "error", proxy: false, signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      });
      if (!response.ok || !response.headers.get("content-type")?.startsWith("application/json") || !response.body) throw denied();
      reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 32768) throw denied();
        chunks.push(value);
      }
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.includes(this.#token)) throw denied();
      const data = JSON.parse(text);
      if (!object(data) || !Array.isArray(data.events) || data.events.length > 50) throw denied();
      const events = data.events.map((event: unknown) => {
        if (!object(event) || !["id", "title", "start", "end"].every((key) =>
          typeof event[key] === "string" && event[key].length <= 512)) throw denied();
        return { id: event.id, title: event.title, start: event.start, end: event.end };
      });
      const result = { events };
      if (JSON.stringify(result).includes(this.#token)) throw denied();
      return result;
    } catch { throw new Error("Брокер: чтение календаря не выполнено"); }
    finally { controller.abort(); await reader?.cancel().catch(() => {}); clearTimeout(timer); }
  }
}
