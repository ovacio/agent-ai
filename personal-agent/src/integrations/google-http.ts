import { record, googleReminder, type CalendarDraft, type CalendarRange, type CalendarChanges } from "./calendar.ts";
import { verifyToolExecution } from "../security.ts";

export const GOOGLE_CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events.owned";
export type GoogleCredentials = Readonly<{ clientId: string; clientSecret: string }>;
export class GoogleHttpError extends Error {
  constructor(readonly status: number) { super("Google Calendar: HTTP " + status + ". Проверьте доступ к календарю и авторизацию."); }
}

export class GoogleHttp {
  #api = "https://www.googleapis.com";
  #oauth = "https://oauth2.googleapis.com";
  #timeoutMs = 10000;
  static localFixture(origin: string, timeoutMs = 1000): GoogleHttp {
    const url = new URL(origin);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/" || url.search || url.hash || url.username || url.password ||
        !Number.isInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 10000) throw new Error("Нужен локальный HTTP-имитатор.");
    const http = new GoogleHttp();
    http.#api = http.#oauth = url.origin;
    http.#timeoutMs = timeoutMs;
    return http;
  }

  async #json(url: URL, init: RequestInit, secrets: readonly string[] = []): Promise<Record<string, unknown>> {
    await verifyToolExecution();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await fetch(url, { ...init, redirect: "error", proxy: false, signal: controller.signal });
      if (!response.ok) { await response.body?.cancel(); throw new GoogleHttpError(response.status); }
      if (init.method === "DELETE" && response.status === 204) return {};
      if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/json") || !response.body) throw new Error();
      reader = response.body.getReader();
      let size = 0;
      const chunks: Uint8Array[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 256 * 1024) throw new Error();
        chunks.push(value);
      }
      const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      const data = JSON.parse(text);
      if (!record(data) || secrets.some((secret) => secret && (text.includes(secret) || JSON.stringify(data).includes(secret)))) throw new Error();
      return data;
    } catch (error) {
      if (error instanceof GoogleHttpError) throw error;
      throw new Error("Google Calendar: запрос не завершён, ответ некорректен или превышен лимит. Содержимое ответа скрыто.");
    } finally { controller.abort(); clearTimeout(timer); await reader?.cancel().catch(() => {}); }
  }

  refresh(credentials: GoogleCredentials, refreshToken: string) {
    return this.#token({ client_id: credentials.clientId, client_secret: credentials.clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" });
  }
  exchange(credentials: GoogleCredentials, code: string, verifier: string, redirectUri: string) {
    return this.#token({ client_id: credentials.clientId, client_secret: credentials.clientSecret, code,
      code_verifier: verifier, redirect_uri: redirectUri, grant_type: "authorization_code" });
  }
  #token(params: Record<string, string>) {
    return this.#json(new URL("/token", this.#oauth), { method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: new URLSearchParams(params) });
  }
  list(calendarId: string, timeZone: string, range: CalendarRange, accessToken: string, secrets: readonly string[], pageToken?: string) {
    const url = this.#eventsUrl(calendarId);
    url.search = new URLSearchParams({ timeMin: range.start, timeMax: range.end, timeZone, singleEvents: "true", orderBy: "startTime",
      showDeleted: "false", maxResults: "100", fields: "nextPageToken,items(id,summary,status,start,end,location,reminders)", ...(pageToken ? { pageToken } : {}) }).toString();
    return this.#json(url, { method: "GET", headers: { Authorization: "Bearer " + accessToken, Accept: "application/json" } }, secrets);
  }
  insert(calendarId: string, timeZone: string, draft: CalendarDraft, id: string, accessToken: string, secrets: readonly string[]) {
    const url = this.#eventsUrl(calendarId);
    url.searchParams.set("sendUpdates", "none");
    return this.#json(url, { method: "POST", headers: { Authorization: "Bearer " + accessToken, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ id, summary: draft.title, start: { dateTime: draft.start, timeZone }, end: { dateTime: draft.end, timeZone },
        ...(draft.location ? { location: draft.location } : {}), reminders: googleReminder(draft.reminderMinutes) }) }, secrets);
  }
  get(calendarId: string, id: string, timeZone: string, token: string, secrets: readonly string[]) {
    const url = this.#eventUrl(calendarId, id);
    url.searchParams.set("timeZone", timeZone);
    return this.#json(url, { method: "GET", headers: { Authorization: "Bearer " + token, Accept: "application/json" } }, secrets);
  }
  patch(calendarId: string, id: string, timeZone: string, changes: CalendarChanges, etag: string, token: string, secrets: readonly string[]) {
    const url = this.#eventUrl(calendarId, id);
    url.searchParams.set("sendUpdates", "none");
    return this.#json(url, { method: "PATCH", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "If-Match": etag },
      body: JSON.stringify({ ...(changes.title !== undefined ? { summary: changes.title } : {}),
        ...(changes.start ? { start: { dateTime: changes.start, timeZone }, end: { dateTime: changes.end, timeZone } } : {}),
        ...(changes.location !== undefined ? { location: changes.location } : {}),
        ...(changes.reminderMinutes !== undefined ? { reminders: googleReminder(changes.reminderMinutes) } : {}) }) }, secrets);
  }
  async remove(calendarId: string, id: string, etag: string, token: string, secrets: readonly string[]) {
    const url = this.#eventUrl(calendarId, id);
    url.searchParams.set("sendUpdates", "none");
    await this.#json(url, { method: "DELETE", headers: { Authorization: "Bearer " + token, "If-Match": etag } }, secrets);
  }
  #eventUrl(calendarId: string, id: string) { return new URL(this.#eventsUrl(calendarId).href + "/" + encodeURIComponent(id)); }
  #eventsUrl(calendarId: string) { return new URL("/calendar/v3/calendars/" + encodeURIComponent(calendarId) + "/events", this.#api); }
}
