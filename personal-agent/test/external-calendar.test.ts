import assert from "node:assert/strict";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { IntegrationGateway } from "../src/integrations/gateway.ts";
import { parseExternalRange, parseIntimeConfig } from "../src/integrations/external-calendar.ts";
import { loadExternalCalendar } from "../src/integrations/external-calendar-config.ts";
import { TsuIntime } from "../src/integrations/tsu-intime.ts";
import { externalCalendarTools } from "../src/tools/external-calendar.ts";
import { intimeConfig, intimeFixture, otherGroup, professorId, roomId } from "./fixtures/tsu-intime.ts";
import { setApprovalHandler } from "../src/security.ts";

const range = { dateFrom: "2026-12-01", dateTo: "2026-12-02" };
for (const args of [null, [], {}, { ...range, approved: true }, { ...range, url: "http://127.0.0.1/" }, { ...range, groupId: "other" },
  { ...range, dateFrom: "2026-02-30" }, { ...range, dateFrom: "завтра" }, { ...range, dateTo: "2026-11-30" },
  { ...range, dateFrom: "2026-12-01T00:00:00+07:00" }, { ...range, dateTo: "2027-01-01" }]) assert.throws(() => parseExternalRange(args));
for (const args of [{ ...range, kind: "group" }, { ...range, id: otherGroup }, { ...range, kind: "group", id: "../../etc" }, { ...range, kind: "url", id: otherGroup }]) assert.throws(() => parseExternalRange(args));
assert.deepEqual(parseExternalRange({ dateFrom: "2024-02-29", dateTo: "2024-02-29" }), { dateFrom: "2024-02-29", dateTo: "2024-02-29" });
assert.ok(Object.isFrozen(parseExternalRange(range)));
for (const config of [{ ...intimeConfig, url: "https://evil.invalid" }, { ...intimeConfig, groupId: "../etc" }, { ...intimeConfig, provider: "google" }]) assert.throws(() => parseIntimeConfig(config));
assert.throws(() => TsuIntime.localFixture(intimeConfig, "https://evil.invalid"));
const root = mkdtempSync(join(tmpdir(), "intime-config-"));
assert.equal(loadExternalCalendar(root), undefined);
writeFileSync(join(root, "external-calendar.json"), JSON.stringify(intimeConfig));
assert.equal(loadExternalCalendar(root)!.externalCalendarInfo.groupId, undefined, "Старая конфигурация не назначает человеку группу автоматически");
const linked = mkdtempSync(join(tmpdir(), "intime-link-"));
symlinkSync(join(root, "external-calendar.json"), join(linked, "external-calendar.json"));
assert.throws(() => loadExternalCalendar(linked));
console.log("✓ inTime: строгие даты, период 1–31 день, фиксированная конфигурация без URL и записи");

const fixture = intimeFixture();
const gateway = new IntegrationGateway({ externalCalendar: fixture.connector() });
let approvals = 0;
setApprovalHandler(async () => { approvals++; return false; });
const previous = { proxy: process.env.HTTPS_PROXY, key: process.env.GATEWAY_KEY, neutral: process.env.NEUTRAL_INTIME_SECRET };
process.env.HTTPS_PROXY = "http://127.0.0.1:1";
process.env.GATEWAY_KEY = crypto.randomUUID(); process.env.NEUTRAL_INTIME_SECRET = crypto.randomUUID();
try {
  const tools = externalCalendarTools(gateway);
  assert.deepEqual(tools.map((tool) => tool.name), ["external_calendar__list_events", "external_calendar__find", "external_calendar__get_profile", "external_calendar__remember_group"]);
  const snapshot = { ...range };
  const operation = tools[0].run(snapshot);
  snapshot.dateTo = "2027-01-01";
  const result = JSON.parse(await operation);
  assert.equal(result.events.length, 4); assert.equal(result.truncated, false);
  assert.equal(result.dateTo, range.dateTo);
  assert.equal(result.groupName, "972303"); assert.equal(result.timeZone, "Asia/Tomsk");
  assert.equal(result.events[0].start, "2026-12-01T08:45:00+07:00");
  assert.equal(result.events[0].end, "2026-12-01T10:20:00+07:00");
  assert.equal(result.events[1].start, "2026-12-01T20:15:00+07:00");
  assert.equal(result.events[0].professor, "Тестовый преподаватель");
  assert.match(result.events[0].location, /216.*Ленина/);
  assert.equal(result.events[0].groups[0].isSubgroup, true);
  assert.equal(JSON.stringify(result).includes("DO_NOT_FORWARD"), false);
  assert.equal(approvals, 0);
  const found = await gateway.findExternalCalendar({ kind: "group", query: "972302" });
  assert.equal(found.matches[0]?.id, otherGroup);
  assert.equal((await gateway.listExternalCalendarEvents({ ...range, kind: "group", id: otherGroup })).subject.name, "972302");
  assert.equal((await gateway.findExternalCalendar({ kind: "professor", query: "Плотников" })).total, 2);
  const cachedCalls = fixture.state.calls.length;
  const next = await gateway.findExternalCalendar({ kind: "professor", query: "Плотников", offset: 1 });
  assert.equal(next.matches.length, 1); assert.equal(next.nextOffset, null);
  assert.equal((await gateway.findExternalCalendar({ kind: "professor", query: "Неизвестный" })).total, 0);
  assert.equal(fixture.state.calls.length, cachedCalls, "Поиск использует только кэш справочника; события не кэшируются");
  const rooms = await gateway.findExternalCalendar({ kind: "audience", query: "216 2 корпус" });
  assert.equal(rooms.total, 1); assert.equal(rooms.matches[0]?.id, roomId);
  assert.equal((await gateway.findExternalCalendar({ kind: "audience", query: "216" })).total, 2);
  for (const [kind, id] of [["professor", professorId], ["audience", roomId]]) {
    assert.equal((await gateway.listExternalCalendarEvents({ ...range, kind, id })).subject.id, id);
  }
  for (const args of [{ kind: "group", query: "972302", url: "http://evil" }, { kind: "bad", query: "test" }, { kind: "professor", query: "test", scopeId: roomId }]) await assert.rejects(gateway.findExternalCalendar(args));
  console.log("✓ Поиск по всему ТГУ: группы, однофамильцы и аудитории; чтение всех трёх типов расписания");
  const before = fixture.state.calls.length;
  await assert.rejects(tools[0].run({ ...range, approved: true }));
  await assert.rejects(gateway.createCalendarEvent({ title: "x", start: "2026-12-01T10:00:00+07:00", end: "2026-12-01T11:00:00+07:00" }));
  assert.equal(fixture.state.calls.length, before);
  fixture.state.mode = "empty";
  assert.equal((await gateway.listExternalCalendarEvents(range)).events.length, 0);
  fixture.state.mode = "ok";
  const firstPage = fixture.state.calls.length;
  assert.equal((await gateway.listExternalCalendarEvents({ dateFrom: "2026-12-01", dateTo: "2026-12-31" })).events.length, 62);
  assert.equal(fixture.state.calls.length - firstPage, 5);
  assert.equal(fixture.state.calls.at(-1)!.searchParams.get("dateTo"), "2026-12-31");
  console.log("✓ inTime: Томск UTC+7, обе границы периода, пустые дни, подгруппы и разбивка на недели");

  for (const transform of [
    (d: any) => ({ ...d, grid: [] }),
    (d: any) => ({ ...d, groups: [] }),
    (d: any) => { d.grid[0].date = "2026-11-30"; return d; },
    (d: any) => { d.grid[0].lessons[1].starts = "6300"; return d; },
    (d: any) => { d.grid[0].lessons[1].ends = 100; return d; },
    (d: any) => { d.grid[0].lessons[1].groups[0].id = "wrong"; return d; },
    (d: any) => { d.grid[0].lessons[1].title = "\x1b[2J"; return d; },
    (d: any) => { d.grid[0].lessons.push(d.grid[0].lessons[1]); return d; },
    (d: any) => { d.grid[0].lessons[1].type = "UNKNOWN"; return d; },
  ]) {
    fixture.state.transform = transform;
    await assert.rejects(gateway.listExternalCalendarEvents(range));
  }
  fixture.state.transform = (d: any) => d;
  for (const mode of ["status", "redirect", "large", "invalid", "html", "utf8"]) {
    fixture.state.mode = mode;
    const before = fixture.state.calls.length;
    await assert.rejects(gateway.listExternalCalendarEvents(range), (e: Error) => !e.message.includes("INTERNAL_ERROR_CANARY"));
    assert.equal(fixture.state.calls.length, before + 1, "Нет redirect, повторов или обхода API");
  }
  console.log("✓ inTime: чужая группа, неполная сетка, испорченные данные, redirect, HTTP-ошибки и переполнение отклоняются");

  fixture.state.mode = "ok";
  fixture.state.transform = (d: any) => { for (const day of d.grid) day.lessons = Array.from({ length: 60 }, (_, i) => ({ ...day.lessons[1], id: "id-" + i })); return d; };
  const large = await gateway.listExternalCalendarEvents({ dateFrom: "2026-12-01", dateTo: "2026-12-07" });
  assert.equal(large.truncated, true); assert.ok(large.events.length <= 200);
  assert.ok(Buffer.byteLength(JSON.stringify(large)) < 128 * 1024);
} finally {
  setApprovalHandler(async () => false);
  for (const [name, value] of [["HTTPS_PROXY", previous.proxy], ["GATEWAY_KEY", previous.key], ["NEUTRAL_INTIME_SECRET", previous.neutral]]) {
    if (value === undefined) delete process.env[name!]; else process.env[name!] = value;
  }
  await fixture.api.stop(true);
}

const slow = intimeFixture(30);
try {
  for (const mode of ["slow", "stream"]) {
    slow.state.mode = mode;
    const started = Date.now();
    await assert.rejects(slow.connector().listEvents(range), /таймаут/);
    assert.ok(Date.now() - started < 1500);
  }
  console.log("✓ inTime: таймаут ограничивает ожидание заголовков и зависшего тела ответа");
} finally { await slow.api.stop(true); }
