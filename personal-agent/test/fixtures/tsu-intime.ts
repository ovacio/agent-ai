import assert from "node:assert/strict";
import { TsuIntime } from "../../src/integrations/tsu-intime.ts";
import type { IntimeConfig } from "../../src/integrations/external-calendar.ts";
import type { GroupProfile } from "../../src/integrations/external-calendar.ts";
import { memoryGroupProfile } from "../../src/integrations/tsu-profile.ts";

export const intimeConfig = { provider: "tsu-intime", facultyId: "aa30cf34-6279-11e9-8107-005056bc52bb", groupId: "b344e210-2c83-11ee-8151-005056bc52bb" } satisfies IntimeConfig;
export const otherGroup = "ac6b8bef-2c83-11ee-8151-005056bc52bb", professorId = "50b5f566-520e-11ed-8170-005056bc2da6", roomId = "c228d4fb-c00e-11ea-8117-005056bc52bb", buildingId = "4761a634-bffd-11ea-8117-005056bc52bb";
export function intimeFixture(timeoutMs = 1000) {
  const state = { mode: "ok", calls: [] as URL[], transform: (data: any): any => data };
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    state.calls.push(url);
    assert.equal(request.method, "GET");
    for (const header of ["authorization", "cookie", "proxy-authorization", "x-api-key"]) assert.equal(request.headers.get(header), null);
    if (url.pathname === "/api/web/v1/faculties") return Response.json([{ id: intimeConfig.facultyId, name: "Высшая ИТ школа" }]);
    if (url.pathname === "/api/web/v1/buildings") return Response.json([{ id: buildingId, name: "2 корпус" }, { id: otherGroup, name: "4 корпус" }]);
    if (url.pathname === "/api/web/v1/professors") return Response.json([{ id: professorId, fullName: "Плотников Павел Евгеньевич" }, { id: otherGroup, fullName: "Плотников Тестовый Однофамилец" }]);
    if (url.pathname === `/api/web/v1/faculties/${intimeConfig.facultyId}/groups`) return Response.json([{ id: intimeConfig.groupId, name: "972303" }, { id: otherGroup, name: "972302" }]);
    if (url.pathname === `/api/web/v1/buildings/${buildingId}/audiences`) return Response.json([{ id: roomId, name: "216 (2)" }]);
    if (url.pathname === `/api/web/v1/buildings/${otherGroup}/audiences`) return Response.json([{ id: otherGroup, name: "216 (4)" }]);
    assert.ok(["group", "professor", "audience"].some((kind) => url.pathname === "/api/web/v1/schedule/" + kind));
    assert.deepEqual([...url.searchParams.keys()].sort(), ["dateFrom", "dateTo", "id"]);
    if (state.mode === "status") return Response.json({ secretDetail: "INTERNAL_ERROR_CANARY" }, { status: 503 });
    if (state.mode === "redirect") return new Response(null, { status: 302, headers: { location: new URL("/forbidden", url).href } });
    if (state.mode === "large") return Response.json({ text: "x".repeat(513 * 1024) });
    if (state.mode === "invalid") return new Response("{", { headers: { "content-type": "application/json" } });
    if (state.mode === "utf8") return new Response(new Uint8Array([0xff]), { headers: { "content-type": "application/json" } });
    if (state.mode === "html") return new Response("<h1>Login</h1>", { headers: { "content-type": "text/html" } });
    if (state.mode === "slow") await Bun.sleep(timeoutMs + 50);
    if (state.mode === "stream") return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{")); } }), { headers: { "content-type": "application/json" } });
    const selectedGroup = url.searchParams.get("id") === otherGroup ? otherGroup : intimeConfig.groupId;
    const group = { id: selectedGroup, name: selectedGroup === otherGroup ? "972302" : "972303 (1)", facultyId: intimeConfig.facultyId, isSubgroup: true };
    const grid = [];
    for (let day = Date.parse(url.searchParams.get("dateFrom")!); day <= Date.parse(url.searchParams.get("dateTo")!); day += 86400000) {
      grid.push({ date: new Date(day).toISOString().slice(0, 10), lessons: state.mode === "empty" ? [] : [
        { type: "EMPTY", starts: 12900, ends: 18600, lessonNumber: 2 },
        { type: "LESSON", id: "lesson-1", title: "Тестовая математика", lessonType: "LECTURE", starts: 6300, ends: 12000, lessonNumber: 1,
          professor: { id: professorId, fullName: "Тестовый преподаватель" }, groups: [group], privateField: "DO_NOT_FORWARD",
          audience: { id: roomId, name: "216 (2)", building: { id: buildingId, name: "2 корпус", address: "пр. Ленина, 36к2" } } },
        { type: "LESSON", id: "lesson-7", title: "Вечерняя практика", lessonType: "PRACTICE", starts: 47700, ends: 53400, lessonNumber: 7,
          professor: { id: professorId, fullName: "Тестовый преподаватель" }, audience: { id: roomId, name: "Онлайн", building: null }, groups: [{ ...group, isSubgroup: false }] },
      ] });
    }
    return Response.json(state.transform({ grid, groups: [{ id: selectedGroup, name: selectedGroup === otherGroup ? "972302" : "972303", faculty: { id: intimeConfig.facultyId } }],
      professors: [{ id: professorId, fullName: "Тестовый преподаватель" }], audiences: [{ id: roomId, name: "216 (2)", building: { id: buildingId } }] }));
  } });
  return { api, state, connector: (profile: GroupProfile = memoryGroupProfile({ id: intimeConfig.groupId, name: "972303", facultyId: intimeConfig.facultyId, facultyName: "Высшая ИТ школа" })) => TsuIntime.localFixture(intimeConfig, String(api.url), timeoutMs, profile) };
}
