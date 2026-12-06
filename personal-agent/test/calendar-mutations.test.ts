import assert from "node:assert/strict";
import { IntegrationGateway } from "../src/integrations/gateway.ts";
import { runCheckedTool, SandboxFatalError, setApprovalHandler } from "../src/security.ts";
import { googleFixture } from "./fixtures/google-calendar.ts";
const fixture = googleFixture();
const gateway = new IntegrationGateway({ calendar: fixture.connector() });
const { state } = fixture;
const draft = { title: "С напоминанием", start: "2026-12-01T14:15:00+07:00", end: "2026-12-01T15:15:00+07:00", reminderMinutes: 30 };
try {
  setApprovalHandler(async () => false);
  await assert.rejects(gateway.updateCalendarEvent({ id: "lecture", changes: { title: "Новое" } }), /не подтверждено/);
  await assert.rejects(gateway.deleteCalendarEvent({ id: "lecture" }), /не подтверждено/);
  assert.equal(state.mutations.length, 0);
  const before = state.calls.length;
  for (const args of [{ id: "../events" }, { id: "lecture", approved: true }, {}]) await assert.rejects(gateway.deleteCalendarEvent(args));
  for (const args of [{ id: "lecture", changes: { approved: true } }, { id: "lecture", changes: {} },
    { id: "lecture", changes: { start: draft.start } }, { id: "lecture", changes: { reminderMinutes: -1 } },
    { id: "lecture", changes: { attendees: ["x"] } }, { id: "lecture", changes: { title: "x" }, approved: true }]) await assert.rejects(gateway.updateCalendarEvent(args));
  for (const reminderMinutes of [-1, 40321, "10", 1.5]) await assert.rejects(gateway.createCalendarEvent({ ...draft, reminderMinutes }));
  assert.equal(state.calls.length, before, "Некорректные аргументы не приводят даже к чтению API");
  setApprovalHandler(async ({ details }) => { assert.match(details, /30 мин/); return true; });
  const created = await gateway.createCalendarEvent(draft);
  assert.deepEqual(state.writes.at(-1)!.reminders, { useDefault: false, overrides: [{ method: "popup", minutes: 30 }] });
  const mutable = { id: created.id, changes: { title: "Перенесённое", start: "2026-12-01T16:00:00+07:00", end: "2026-12-01T17:00:00+07:00", reminderMinutes: null } };
  setApprovalHandler(async ({ action, details }) => {
    assert.match(action, /update_event/);
    const preview = JSON.parse(details);
    assert.equal(preview.before.id, created.id); assert.equal(preview.before.title, draft.title);
    assert.equal(preview.changes.title, "Перенесённое");
    mutable.changes.title = "Подмена"; return true;
  });
  const updated = await gateway.updateCalendarEvent(mutable);
  assert.equal(updated.title, "Перенесённое");
  assert.equal(updated.start, "2026-12-01T16:00:00+07:00");
  assert.deepEqual(state.mutations.at(-1)!.body!.reminders, { useDefault: false });
  setApprovalHandler(async () => true);
  state.mode = "conflict";
  const count = state.mutations.length;
  await assert.rejects(gateway.updateCalendarEvent({ id: created.id, changes: { title: "Conflict" } }), /изменилось/);
  await assert.rejects(gateway.deleteCalendarEvent({ id: created.id }), /изменилось/);
  assert.equal(state.mutations.length, count);
  for (state.mode of ["guests", "series", "missing", "redirect", "slow"]) {
    await assert.rejects(gateway.deleteCalendarEvent({ id: created.id }));
    await assert.rejects(gateway.updateCalendarEvent({ id: created.id, changes: { title: "x" } }));
  }
  assert.equal(state.mutations.length, count);
  state.mode = "normal";
  setApprovalHandler(async ({ details }) => { assert.equal(JSON.parse(details).event.title, "Перенесённое"); return true; });
  assert.deepEqual(await gateway.deleteCalendarEvent({ id: created.id }), { deleted: true, id: created.id });
  assert.equal(state.mutations.at(-1)!.method, "DELETE");
  assert.equal(state.events.some((event) => event.id === created.id), false);

  const fresh = new IntegrationGateway({ calendar: fixture.connector() });
  setApprovalHandler(async () => true);
  const beforeRefresh = state.tokens.length;
  const beforeWrite = state.writes.length;
  await assert.rejects(runCheckedTool(async () => {
    if (state.tokens.length > beforeRefresh) throw new SandboxFatalError("ВМ отключилась во время обновления OAuth");
  }, () => fresh.createCalendarEvent(draft)), SandboxFatalError);
  assert.equal(state.tokens.length, beforeRefresh + 1);
  assert.equal(state.writes.length, beforeWrite, "После потери ВМ обновление токена не переходит к записи события");
  console.log("✓ Изменение/удаление: точное подтверждение, If-Match/412, отказ, защита аргументов и отсутствие повторов");
  console.log("✓ Уведомление Google: popup за заданное число минут и отключение через null; гости и целые серии запрещены");
} finally { setApprovalHandler(async () => false); await fixture.api.stop(true); }
