import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { IntegrationGateway } from "../src/integrations/gateway.ts";
import { parseCalendarDraft, parseCalendarRange } from "../src/integrations/calendar.ts";
import { GoogleHttp } from "../src/integrations/google-http.ts";
import { authorizeGoogle } from "../src/integrations/google-oauth.ts";
import { loadCalendarConfig, loadGoogleCredentials, loadGoogleRefreshToken, loadPersonalCalendar, readLocalJson, saveGoogleRefreshToken } from "../src/integrations/calendar-config.ts";
import { calendarTools } from "../src/tools/calendar.ts";
import { setApprovalHandler } from "../src/security.ts";
import { googleFixture } from "./fixtures/google-calendar.ts";

const fixture = googleFixture();
const { state, api, http, credentials, refreshToken, accessToken } = fixture;
const range = { start: "2026-12-01T00:00:00+07:00", end: "2026-12-04T00:00:00+07:00" };
const draft = { title: "Консультация", start: "2026-12-01T10:00:00+07:00", end: "2026-12-01T11:00:00+07:00", location: "Аудитория 3" };
const secrets = [credentials.clientSecret, refreshToken, accessToken];
const safeError = (error: unknown) => error instanceof Error && secrets.every((secret) => !error.message.includes(secret));
let proxyCalls = 0;
const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { proxyCalls++; return new Response("forbidden", { status: 502 }); } });
const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];
const previous = proxyKeys.map((key) => [key, process.env[key]] as const);
for (const key of proxyKeys) process.env[key] = key.toLowerCase() === "no_proxy" ? "" : String(proxy.url);

try {
  const gateway = new IntegrationGateway({ calendar: fixture.connector() });
  for (const bad of [null, {}, { ...range, approved: true }, { ...range, url: String(api.url) }, { ...range, start: "2026-02-30T12:00:00Z" },
    { ...range, end: range.start }, { ...range, start: "2026-12-01T10:00:00" }, { ...range, end: "2027-12-01T10:00:00Z" }]) {
    assert.throws(() => parseCalendarRange(bad));
  }
  for (const bad of [{ ...draft, approved: true }, { ...draft, attendees: ["someone@example.com"] }, { ...draft, title: "\x1b[2J" },
    { ...draft, title: "x".repeat(201) }, { ...draft, location: null }, { ...draft, start: "2026-12-01T25:00:00Z" }, { ...draft, end: "2026-12-10T11:00:00+07:00" }]) {
    assert.throws(() => parseCalendarDraft(bad));
  }
  assert.equal(state.calls.length, 0);
  assert.equal(parseCalendarRange({ start: "2026-12-01T00:00:00.000Z", end: "2026-12-01T01:00:00.000Z" }).start, "2026-12-01T00:00:00.000Z");
  setApprovalHandler(async () => { throw new Error("Чтение не должно просить согласие на запись"); });
  const schedule = await gateway.listCalendarEvents(range);
  assert.equal(schedule.events.length, 2);
  assert.equal(schedule.events[1].allDay, true);
  assert.equal(schedule.events[1].end, "2026-12-03");
  assert.equal(state.writes.length, 0);
  assert.ok(secrets.every((secret) => !JSON.stringify(schedule).includes(secret)));
  assert.equal("private" in schedule, false);
  console.log("✓ Календарь: строгие аргументы, явный часовой пояс, чтение обычных событий и событий на весь день");

  const beforeDeny = state.calls.length;
  setApprovalHandler(async () => false);
  await assert.rejects(gateway.createCalendarEvent(draft), /не подтверждено/);
  await assert.rejects(gateway.createCalendarEvent({ ...draft, approved: true }), /approved/);
  assert.equal(state.calls.length, beforeDeny);
  const mutable = { ...draft };
  setApprovalHandler(async ({ action, details }) => {
    assert.match(action, /calendar.create_event/);
    const preview = JSON.parse(details);
    assert.equal(preview.title, draft.title);
    assert.equal(preview.calendar, "primary");
    assert.equal(preview.timeZone, "Asia/Tomsk");
    assert.equal(preview.start, draft.start);
    assert.equal(preview.location, draft.location);
    assert.match(preview.localStart, /10:00:00/);
    mutable.title = "Незаметная подмена";
    return true;
  });
  const created = await gateway.createCalendarEvent(mutable);
  assert.equal(created.title, draft.title);
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].summary, draft.title);
  await assert.rejects(gateway.createCalendarEvent(draft), /уже отправлялась/);
  await assert.rejects(gateway.createCalendarEvent({ ...draft, start: "2026-12-01T03:00:00Z", end: "2026-12-01T04:00:00Z" }), /уже отправлялась/);
  assert.equal(state.writes.length, 1);
  assert.throws(() => gateway.grant("calendar.list_events", { date: "2026-12-01" }), /не разрешены/, "MCP не получает доступ к реальному аккаунту");
  const tools = calendarTools(gateway);
  assert.deepEqual(tools.map((tool) => tool.name), ["calendar__list_events", "calendar__create_event", "calendar__update_event", "calendar__delete_event"]);
  console.log("✓ Календарь: отказ и approved не пишут в API; подтверждается точный снимок; повтор не создаёт дубликат");

  state.mode = "pages";
  assert.deepEqual((await gateway.listCalendarEvents(range)).events.map((event) => event.id), ["first", "second"]);
  state.mode = "many";
  const limited = await gateway.listCalendarEvents(range);
  assert.equal(limited.events.length, 200); assert.equal(limited.truncated, true);
  state.mode = "empty-pages";
  const beforeEmpty = state.calls.length;
  assert.equal((await gateway.listCalendarEvents(range)).truncated, true);
  assert.equal(state.calls.length, beforeEmpty + 10);
  for (state.mode of ["cycle", "duplicates", "reflect", "escaped-secret", "broken", "large", "invalid", "error", "slow", "redirect"]) {
    await assert.rejects(gateway.listCalendarEvents(range), safeError);
  }
  assert.equal(state.calls.some((call) => call.path === "/forbidden"), false);
  state.mode = "empty";
  assert.deepEqual((await gateway.listCalendarEvents(range)).events, []);
  const refreshes = state.tokens.length;
  state.mode = "unauthorized";
  await assert.rejects(gateway.listCalendarEvents(range), safeError);
  assert.equal(state.tokens.length, refreshes + 1, "401 чтения обновляет токен только один раз");
  state.mode = "normal";
  for (state.oauthMode of ["denied", "scope"]) await assert.rejects(new IntegrationGateway({ calendar: fixture.connector() }).listCalendarEvents(range), safeError);
  state.oauthMode = "normal";
  assert.equal(proxyCalls, 0);
  console.log("✓ Google API: пагинация, лимиты, таймаут, 401/403, redirect, proxy и отражённые секреты обработаны");

  setApprovalHandler(async () => true);
  for (state.mode of ["committed-error", "wrong-created", "slow"]) {
    const isolated = new IntegrationGateway({ calendar: fixture.connector() });
    await assert.rejects(isolated.createCalendarEvent(draft), /Исход может быть неизвестен/);
    const beforeRetry: number = state.calls.length;
    await assert.rejects(isolated.createCalendarEvent(draft), /уже отправлялась/);
    assert.equal(state.calls.length, beforeRetry);
  }
  state.mode = "normal";
  console.log("✓ После неоднозначного ответа на запись нет автоматического повтора и ложного сообщения об успехе");

  let browser!: Promise<void>;
  let callbackUrl = "";
  const authorized = await authorizeGoogle(credentials, (link) => {
    browser = (async () => {
      const url = new URL(link);
      assert.equal(url.origin, "https://accounts.google.com");
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      const callback = new URL(url.searchParams.get("redirect_uri")!);
      callbackUrl = callback.href;
      callback.search = new URLSearchParams({ state: "forged", code: "fake" }).toString();
      assert.equal((await fetch(callback, { proxy: false })).status, 400);
      callback.searchParams.set("state", url.searchParams.get("state")!);
      const result = await fetch(callback, { proxy: false });
      assert.equal(result.status, 200);
      assert.equal(result.headers.get("referrer-policy"), "no-referrer");
      assert.ok(!(await result.text()).includes("fake"));
      // Проверка PKCE после обмена ниже.
      callbackUrl += "#" + url.searchParams.get("code_challenge");
    })();
  }, http, 2000);
  await browser;
  assert.equal(authorized, refreshToken);
  const exchange = state.tokens.at(-1)!;
  assert.equal(exchange.get("code"), "fake");
  assert.equal(createHash("sha256").update(exchange.get("code_verifier")!).digest("base64url"), callbackUrl.split("#")[1]);
  await assert.rejects(fetch(callbackUrl.split("#")[0], { proxy: false }));
  await assert.rejects(authorizeGoogle(credentials, () => {}, http, 20), /Время входа/);
  let deniedCallback!: Promise<Response>;
  await assert.rejects(authorizeGoogle(credentials, (link) => {
    const url = new URL(link), callback = new URL(url.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({ state: url.searchParams.get("state")!, error: "access_denied" }).toString();
    deniedCallback = fetch(callback, { proxy: false });
  }, http, 2000), /не предоставлен/);
  await deniedCallback;
  assert.throws(() => GoogleHttp.localFixture("https://example.com"));
  console.log("✓ OAuth: localhost callback, state, PKCE, отказ, таймаут и закрытие сервера; код/токен не печатаются");

  const root = mkdtempSync(join(tmpdir(), "agent-calendar-test-"));
  assert.equal(loadPersonalCalendar(root), undefined);
  const localConfig = { provider: "google", calendarId: "primary", timeZone: "Asia/Tomsk" };
  writeFileSync(join(root, "calendar.json"), JSON.stringify(localConfig));
  assert.deepEqual(loadCalendarConfig(root), localConfig);
  mkdirSync(join(root, ".secrets"), { mode: 0o700 });
  const clientPath = join(root, ".secrets/google-oauth-client.json");
  writeFileSync(clientPath, JSON.stringify({ installed: { client_id: credentials.clientId, client_secret: credentials.clientSecret, token_uri: "http://attacker.invalid" } }), { mode: 0o600 });
  assert.deepEqual(loadGoogleCredentials(root), credentials);
  saveGoogleRefreshToken(root, credentials, refreshToken);
  assert.equal(loadGoogleRefreshToken(root, credentials), refreshToken);
  assert.equal(statSync(join(root, ".secrets/google-calendar-token.json")).mode & 0o777, 0o600);
  assert.equal(loadPersonalCalendar(root)!.calendarInfo.calendarId, "primary");
  assert.ok(!readFileSync(join(root, ".secrets/google-calendar-token.json"), "utf8").includes(accessToken));
  if (process.platform !== "win32") {
    chmodSync(clientPath, 0o644);
    assert.throws(() => loadGoogleCredentials(root));
    chmodSync(clientPath, 0o600);
    symlinkSync(clientPath, join(root, "link.json"));
    assert.throws(() => readLocalJson(join(root, "link.json"), true));
  }
  writeFileSync(join(root, "calendar.json"), JSON.stringify({ ...localConfig, origin: "http://attacker.invalid" }));
  assert.throws(() => loadCalendarConfig(root));
  console.log("✓ Локальная конфигурация: без произвольных URL; секреты в отдельных файлах 600, ссылки запрещены");
} finally {
  setApprovalHandler(async () => false);
  for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await api.stop(true); await proxy.stop(true);
}
