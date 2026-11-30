import { constants, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { calendarText, calendarTimeZone, record } from "./calendar.ts";
import { GoogleCalendar } from "./google-calendar.ts";
import { GOOGLE_CALENDAR_SCOPE, type GoogleCredentials } from "./google-http.ts";
import { IntegrationGateway } from "./gateway.ts";

export type CalendarConfig = Readonly<{ provider: "google"; calendarId: string; timeZone: string }>;
export function readLocalJson(path: string, privateFile = false): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32768 ||
        (privateFile && process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid!()))) {
      throw new Error("Календарь: нужен обычный файл владельца с правами 600 (для каталога — 700).");
    }
    try { return JSON.parse(readFileSync(fd, "utf8")); }
    catch { throw new Error("Календарь: некорректный JSON в локальной конфигурации."); }
  } finally { closeSync(fd); }
}
export function loadCalendarConfig(root = process.cwd()): CalendarConfig | undefined {
  const path = join(root, "calendar.json");
  if (!existsSync(path)) return undefined;
  const data = readLocalJson(path);
  if (!record(data) || Object.keys(data).length !== 3 || data.provider !== "google") throw new Error("Календарь: calendar.json должен содержать provider, calendarId и timeZone.");
  return Object.freeze({ provider: "google", calendarId: calendarText(data.calendarId, 256), timeZone: calendarTimeZone(data.timeZone) });
}
export function privateDirectory(root: string): string {
  const path = join(root, ".secrets");
  if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid!()))) {
    throw new Error("Календарь: .secrets должен быть каталогом владельца с правами 700, без символических ссылок.");
  }
  return path;
}
export function loadGoogleCredentials(root: string): GoogleCredentials {
  const data = readLocalJson(join(privateDirectory(root), "google-oauth-client.json"), true);
  if (!record(data) || !record(data.installed)) throw new Error("Календарь: нужен OAuth JSON клиента типа Desktop app (installed).");
  const clientId = calendarText(data.installed.client_id, 256);
  if (!clientId.endsWith(".apps.googleusercontent.com")) throw new Error("Календарь: неверный OAuth client_id.");
  return Object.freeze({ clientId, clientSecret: calendarText(data.installed.client_secret, 512) });
}
export function loadGoogleRefreshToken(root: string, credentials: GoogleCredentials): string {
  const data = readLocalJson(join(privateDirectory(root), "google-calendar-token.json"), true);
  if (!record(data) || data.client_id !== credentials.clientId || data.scope !== GOOGLE_CALENDAR_SCOPE) throw new Error("Календарь: требуется bun run calendar:connect для этого OAuth-клиента.");
  return calendarText(data.refresh_token, 8192);
}
export function saveGoogleRefreshToken(root: string, credentials: GoogleCredentials, token: string) {
  const directory = privateDirectory(root);
  const target = join(directory, "google-calendar-token.json");
  if (existsSync(target)) readLocalJson(target, true);
  const temporary = join(directory, "google-calendar-token-" + crypto.randomUUID() + ".json");
  writeFileSync(temporary, JSON.stringify({ client_id: credentials.clientId, scope: GOOGLE_CALENDAR_SCOPE, refresh_token: calendarText(token, 8192) }) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(temporary, target);
}
export function loadPersonalCalendar(root = process.cwd()): IntegrationGateway | undefined {
  const config = loadCalendarConfig(root);
  if (!config) return undefined;
  try {
    const credentials = loadGoogleCredentials(root);
    return new IntegrationGateway({ calendar: new GoogleCalendar({ ...config, credentials, refreshToken: loadGoogleRefreshToken(root, credentials) }) });
  } catch { throw new Error("Календарь настроен, но доступ не загружен. Проверьте .secrets (700), JSON-файлы (600) и выполните bun run calendar:connect."); }
}
