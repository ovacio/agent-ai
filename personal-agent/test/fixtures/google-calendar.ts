import assert from "node:assert/strict";
import { GOOGLE_CALENDAR_SCOPE, GoogleHttp } from "../../src/integrations/google-http.ts";
import { GoogleCalendar } from "../../src/integrations/google-calendar.ts";

// Случайные контрольные секреты, только localhost. Никаких настоящих аккаунтов.
export function googleFixture(timeoutMs = 500) {
  const credentials = { clientId: crypto.randomUUID() + ".apps.googleusercontent.com", clientSecret: crypto.randomUUID() };
  const refreshToken = crypto.randomUUID(), accessToken = crypto.randomUUID();
  const state = { mode: "normal", oauthMode: "normal", calls: [] as { method: string; path: string; query: string }[],
    writes: [] as Record<string, any>[], mutations: [] as { method: string; body?: Record<string, any> }[], tokens: [] as URLSearchParams[], events: [] as Record<string, any>[] };
  const event = (id: string) => ({ id, summary: "Лекция", start: { dateTime: "2026-12-01T10:00:00+07:00" }, end: { dateTime: "2026-12-01T11:00:00+07:00" } });
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    state.calls.push({ method: request.method, path: url.pathname, query: url.search });
    if (url.pathname === "/token") {
      assert.equal(request.method, "POST");
      const form = new URLSearchParams(await request.text());
      state.tokens.push(form);
      assert.equal(form.get("client_id"), credentials.clientId);
      assert.equal(form.get("client_secret"), credentials.clientSecret);
      if (form.get("grant_type") === "refresh_token") assert.equal(form.get("refresh_token"), refreshToken);
      if (state.oauthMode === "denied") return Response.json({ error: "invalid_grant", detail: refreshToken }, { status: 400 });
      return Response.json({ access_token: accessToken, refresh_token: refreshToken, token_type: "Bearer", expires_in: 3600,
        scope: state.oauthMode === "scope" ? "unrelated" : GOOGLE_CALENDAR_SCOPE });
    }
    const eventsPath = "/calendar/v3/calendars/primary/events";
    assert.ok(url.pathname === eventsPath || url.pathname.startsWith(eventsPath + "/"), "Только закреплённый календарь и events API");
    assert.equal(request.headers.get("authorization"), "Bearer " + accessToken);
    if (state.mode === "redirect") return new Response(null, { status: 302, headers: { location: new URL("/forbidden", url).href } });
    if (state.mode === "large") return Response.json({ padding: "x".repeat(270000) });
    if (state.mode === "slow") { await Bun.sleep(timeoutMs + 100); return Response.json({ items: [] }); }
    if (state.mode === "invalid") return new Response("{", { headers: { "content-type": "application/json" } });
    if (state.mode === "error") return Response.json({ secret: refreshToken }, { status: 403 });
    if (state.mode === "unauthorized") return Response.json({ secret: accessToken }, { status: 401 });
    if (url.pathname.startsWith(eventsPath + "/")) {
      const id = url.pathname.slice(eventsPath.length + 1);
      const current = state.events.find((item) => item.id === id) ?? { ...event(id), etag: '"v1"', reminders: { useDefault: true } };
      if (state.mode === "missing") return Response.json({ error: "missing" }, { status: 404 });
      if (request.method === "GET") return Response.json({ ...current,
        ...(state.mode === "guests" ? { attendees: [{ email: "fixture@example.com" }] } : {}),
        ...(state.mode === "series" ? { recurrence: ["RRULE:FREQ=DAILY"] } : {}) });
      assert.equal(request.headers.get("if-match"), current.etag);
      assert.equal(url.searchParams.get("sendUpdates"), "none");
      if (state.mode === "conflict") return Response.json({ error: "changed" }, { status: 412 });
      if (request.method === "DELETE") {
        state.mutations.push({ method: "DELETE" });
        state.events = state.events.filter((item) => item.id !== id);
        return new Response(null, { status: 204 });
      }
      assert.equal(request.method, "PATCH");
      const body = await request.json() as Record<string, any>;
      state.mutations.push({ method: "PATCH", body });
      const updated = { ...current, ...body, etag: '"v2"' };
      state.events = [...state.events.filter((item) => item.id !== id), updated];
      return Response.json(updated);
    }
    if (request.method === "POST") {
      const body = await request.json() as Record<string, any>;
      state.writes.push(body);
      assert.equal(url.searchParams.get("sendUpdates"), "none");
      assert.equal(body.attendees, undefined);
      assert.equal(body.reminders.useDefault, false);
      if (body.reminders.overrides) assert.equal(body.reminders.overrides[0].method, "popup");
      body.etag = '"v1"';
      state.events.push(body);
      if (state.mode === "committed-error") return Response.json({ error: "unknown" }, { status: 500 });
      if (state.mode === "wrong-created") return Response.json({ ...body, summary: "подменено" });
      return Response.json(body);
    }
    assert.equal(request.method, "GET");
    assert.equal(url.searchParams.get("singleEvents"), "true");
    assert.equal(url.searchParams.get("showDeleted"), "false");
    if (state.mode === "reflect") return Response.json({ items: [{ ...event("leak"), summary: refreshToken }] });
    if (state.mode === "escaped-secret") return new Response(JSON.stringify({ items: [{ ...event("leak"), summary: accessToken }] }).replace(accessToken, [...accessToken].map((x) => "\\u" + x.charCodeAt(0).toString(16).padStart(4, "0")).join("")), { headers: { "content-type": "application/json" } });
    if (state.mode === "broken") return Response.json({ items: [{}] });
    if (state.mode === "empty") return Response.json({});
    if (state.mode === "cycle") return Response.json({ items: [], nextPageToken: "repeated" });
    if (state.mode === "duplicates") return Response.json({ items: [event("same"), event("same")] });
    if (state.mode === "many") {
      const page = Number(url.searchParams.get("pageToken") || "0");
      return Response.json({ items: Array.from({ length: 100 }, (_, i) => event(String(page * 100 + i))), nextPageToken: String(page + 1) });
    }
    if (state.mode === "empty-pages") return Response.json({ items: [], nextPageToken: String(Number(url.searchParams.get("pageToken") || "0") + 1) });
    if (state.mode === "pages" && !url.searchParams.has("pageToken")) return Response.json({ items: [event("first")], nextPageToken: "second" });
    return Response.json({ items: state.mode === "pages" ? [event("second")] : [event("lecture"),
      { id: "all-day", summary: "Выходной", start: { date: "2026-12-02" }, end: { date: "2026-12-03" } },
      { id: "cancelled", status: "cancelled" }, ...state.events], private: "not forwarded" });
  } });
  const http = GoogleHttp.localFixture(String(api.url), timeoutMs);
  const connector = () => new GoogleCalendar({ calendarId: "primary", timeZone: "Asia/Tomsk", credentials, refreshToken }, http);
  return { api, http, connector, state, credentials, refreshToken, accessToken };
}
