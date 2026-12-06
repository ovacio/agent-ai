import { calendarText, calendarTimeZone, checkReminderResult, parseGoogleEvent, record, type CalendarConnector, type CalendarDraft, type CalendarEvent, type CalendarRange, type CalendarSchedule, type CalendarChanges, type CalendarSnapshot } from "./calendar.ts";
import { GOOGLE_CALENDAR_SCOPE, GoogleHttp, GoogleHttpError, type GoogleCredentials } from "./google-http.ts";
import { SandboxFatalError } from "../security.ts";

export class GoogleCalendar implements CalendarConnector {
  readonly calendarId: string;
  readonly timeZone: string;
  #credentials: GoogleCredentials;
  #refreshToken: string;
  #http: GoogleHttp;
  #access?: { token: string; expires: number };
  #refreshing?: Promise<string>;
  constructor(options: { calendarId: string; timeZone: string; credentials: GoogleCredentials; refreshToken: string }, http = new GoogleHttp()) {
    this.calendarId = calendarText(options.calendarId, 256);
    this.timeZone = calendarTimeZone(options.timeZone);
    this.#credentials = Object.freeze({ ...options.credentials });
    this.#refreshToken = calendarText(options.refreshToken, 8192);
    this.#http = http;
  }
  async #accessToken(): Promise<string> {
    if (this.#access && this.#access.expires > Date.now() + 30000) return this.#access.token;
    if (this.#refreshing) return this.#refreshing;
    this.#refreshing = (async () => {
      const data = await this.#http.refresh(this.#credentials, this.#refreshToken);
      if (data.token_type !== "Bearer" || typeof data.expires_in !== "number" || data.expires_in < 60 || data.expires_in > 86400 ||
          (data.scope !== undefined && (typeof data.scope !== "string" || !data.scope.split(" ").includes(GOOGLE_CALENDAR_SCOPE)))) {
        throw new Error("Google Calendar: некорректный токен или отсутствует разрешение календаря. Выполните calendar:connect.");
      }
      const token = calendarText(data.access_token, 8192);
      this.#access = { token, expires: Date.now() + data.expires_in * 1000 };
      return token;
    })();
    try { return await this.#refreshing; }
    catch (error) {
      if (error instanceof SandboxFatalError) throw error;
      throw new Error("Google Calendar: не удалось обновить доступ. Проверьте сеть или выполните bun run calendar:connect.");
    }
    finally { this.#refreshing = undefined; }
  }
  #secrets(token: string) { return [token, this.#refreshToken, this.#credentials.clientSecret]; }
  async listEvents(range: CalendarRange): Promise<CalendarSchedule> {
    const events: CalendarEvent[] = [];
    const cursors = new Set<string>(), ids = new Set<string>();
    let pageToken: string | undefined;
    let token = await this.#accessToken();
    for (let page = 0; page < 10; page++) {
      let data;
      try { data = await this.#http.list(this.calendarId, this.timeZone, range, token, this.#secrets(token), pageToken); }
      catch (error) {
        if (!(error instanceof GoogleHttpError) || error.status !== 401 || page !== 0) throw error;
        this.#access = undefined;
        token = await this.#accessToken(); // Только GET допускает одну повторную авторизацию.
        data = await this.#http.list(this.calendarId, this.timeZone, range, token, this.#secrets(token), pageToken);
      }
      if (data.items !== undefined && !Array.isArray(data.items)) throw new Error("Календарь: некорректный список событий.");
      const items = (data.items ?? []) as unknown[];
      if (items.length > 100) throw new Error("Календарь: превышен размер страницы.");
      for (const item of items) {
        if (record(item) && item.status === "cancelled") continue;
        if (events.length === 200) return { events, truncated: true, timeZone: this.timeZone };
        const event = parseGoogleEvent(item);
        if (ids.has(event.id)) throw new Error("Календарь: API повторил событие при пагинации.");
        ids.add(event.id);
        events.push(event);
      }
      if (!data.nextPageToken) return { events, truncated: false, timeZone: this.timeZone };
      pageToken = calendarText(data.nextPageToken, 2048);
      if (cursors.has(pageToken)) throw new Error("Календарь: API повторил страницу.");
      cursors.add(pageToken);
      if (events.length >= 200 || page === 9) return { events, truncated: true, timeZone: this.timeZone };
    }
    throw new Error("Календарь: превышен лимит страниц.");
  }
  async createEvent(draft: CalendarDraft, id: string): Promise<CalendarEvent> {
    const token = await this.#accessToken();
    // Единственная попытка POST. Повтор после таймаута мог бы создать дубликат.
    const data = await this.#http.insert(this.calendarId, this.timeZone, draft, id, token, this.#secrets(token));
    const event = parseGoogleEvent(data);
    checkReminderResult(event, draft.reminderMinutes);
    if (event.id !== id || event.title !== draft.title || event.location !== draft.location || event.allDay || Date.parse(event.start) !== Date.parse(draft.start) || Date.parse(event.end) !== Date.parse(draft.end)) {
      throw new Error("Календарь: API вернул данные, отличающиеся от подтверждённых.");
    }
    return event;
  }
  async getEvent(id: string): Promise<CalendarSnapshot> {
    const token = await this.#accessToken();
    const data = await this.#http.get(this.calendarId, id, this.timeZone, token, this.#secrets(token));
    // Не затрагиваем приглашённых, целую серию и специальные типы событий.
    if (data.recurrence || (Array.isArray(data.attendees) && data.attendees.length) ||
        (data.eventType !== undefined && data.eventType !== "default") || (record(data.organizer) && data.organizer.self === false)) {
      throw new Error("Календарь: изменение/удаление поддерживается для личного события без гостей или отдельного экземпляра серии.");
    }
    const event = parseGoogleEvent(data);
    if (event.id !== id) throw new Error("Календарь: неверный ID ответа.");
    const etag = calendarText(data.etag, 256);
    if (!/^"[\x21\x23-\x7e]+"$/.test(etag)) throw new Error("Календарь: некорректная версия события.");
    return { event, etag, reminders: event.reminders ?? { useDefault: true } };
  }
  async updateEvent(id: string, changes: CalendarChanges, etag: string): Promise<CalendarEvent> {
    const token = await this.#accessToken();
    const result = parseGoogleEvent(await this.#http.patch(this.calendarId, id, this.timeZone, changes, etag, token, this.#secrets(token)));
    if (changes.reminderMinutes !== undefined) checkReminderResult(result, changes.reminderMinutes);
    if (result.id !== id || (changes.title !== undefined && result.title !== changes.title) ||
        (changes.start && (Date.parse(result.start) !== Date.parse(changes.start) || Date.parse(result.end) !== Date.parse(changes.end!))) ||
        (changes.location !== undefined && (result.location ?? null) !== changes.location)) throw new Error("Календарь: результат изменения не соответствует запросу.");
    return result;
  }
  async deleteEvent(id: string, etag: string): Promise<void> {
    const token = await this.#accessToken();
    await this.#http.remove(this.calendarId, id, etag, token, this.#secrets(token));
  }
}
