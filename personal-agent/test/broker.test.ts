import assert from "node:assert/strict";
import { BROKER_OPERATION, IntegrationGateway } from "../src/integrations/gateway.ts";
import { connectServer } from "../src/tools/mcp.ts";
import { parseMcpPolicies } from "../src/sandbox/mcp-policy.ts";
import { SandboxFatalError, setApprovalHandler } from "../src/security.ts";

const token = crypto.randomUUID();
let requests = 0, mode = "normal";
let received: (() => void) | undefined;
let proxyRequests = 0;
const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { proxyRequests++; return new Response("proxy forbidden", { status: 502 }); } });
const proxyKeys = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];
const previousProxyEnv = proxyKeys.map((key) => [key, process.env[key]] as const);
for (const key of proxyKeys) process.env[key] = key.toLowerCase() === "no_proxy" ? "" : String(proxy.url);
const api = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  requests++;
  received?.();
  assert.equal(request.method, "GET");
  assert.equal(new URL(request.url).pathname, "/calendar/events");
  assert.equal(new URL(request.url).search, "?date=2026-11-28");
  assert.equal(request.headers.get("authorization"), "Bearer " + token);
  if (mode === "redirect") return new Response(null, { status: 302, headers: { location: new URL("/forbidden", request.url).href } });
  if (mode === "slow") { await Bun.sleep(2500); return Response.json({ events: [] }); }
  if (mode === "large") return Response.json({ events: [], padding: "x".repeat(40000) });
  if (mode === "error") return new Response(token, { status: 401 });
  if (mode === "broken") return Response.json({ events: [{}] });
  return Response.json({ events: [{ id: "demo", title: mode === "reflect" ? token : "Lecture", start: "12:00", end: "13:00", ignored: "not forwarded" }], private: "not forwarded" });
} });
try {
  const gateway = new IntegrationGateway({ origin: String(api.url), token });
  const args = { date: "2026-11-28" };
  const request = { operation: BROKER_OPERATION, arguments: args };
  const grant = gateway.grant(BROKER_OPERATION, args);
  args.date = "2026-11-29";
  for (const bad of [
    { operation: "fetch", arguments: { url: String(api.url) } },
    { operation: "github.list_issues", arguments: {} },
    { ...request, arguments: { date: "2026-11-29" } },
    { ...request, arguments: { date: "2026-11-28", approved: true } },
    { ...request, headers: { Authorization: "Bearer attacker" } }, null,
  ]) await assert.rejects(grant.exchange(bad));
  assert.equal(requests, 0);
  const valid = { operation: BROKER_OPERATION, arguments: { date: "2026-11-28" } };
  assert.deepEqual(await grant.exchange(valid), { events: [{ id: "demo", title: "Lecture", start: "12:00", end: "13:00" }] });
  await assert.rejects(grant.exchange(valid));
  assert.equal(requests, 1, "Одна выдача права не допускает повторения");
  for (mode of ["redirect", "large", "error", "reflect", "broken", "slow"]) {
    const count: number = requests;
    await assert.rejects(gateway.grant(BROKER_OPERATION, valid.arguments).exchange(valid), (error) =>
      error instanceof Error && !error.message.includes(token));
    assert.equal(requests, count + 1, "Redirect не выполняется");
  }
  const cancelled = new AbortController();
  cancelled.abort();
  const beforeCancelled = requests;
  await assert.rejects(gateway.grant(BROKER_OPERATION, valid.arguments).exchange(valid, cancelled.signal));
  assert.equal(requests, beforeCancelled, "Отозванное разрешение не вызывает HTTP");
  mode = "slow";
  const controller = new AbortController();
  const arrived = new Promise<void>((resolve) => { received = resolve; });
  const pending = gateway.grant(BROKER_OPERATION, valid.arguments).exchange(valid, controller.signal);
  await arrived;
  const abortedAt = Date.now();
  controller.abort();
  await assert.rejects(pending);
  assert.ok(Date.now() - abortedAt < 1000, "Закрытие MCP отменяет HTTP без ожидания двухсекундного лимита коннектора");
  received = undefined;
  for (const args of [{ date: "2026-02-30" }, { date: "bad" }, {}, { date: "2026-11-28", url: "http://example.com" }]) {
    assert.throws(() => gateway.grant(BROKER_OPERATION, args));
  }
  assert.throws(() => gateway.grant("calendar.create_event" as any, valid.arguments));
  for (const origin of ["https://example.com", "http://127.0.0.1/path", "http://user:password@127.0.0.1"]) {
    assert.throws(() => new IntegrationGateway({ origin, token }));
  }

  const policy = parseMcpPolicies({ servers: [{ name: "calendar", image: "test:local", command: ["/server"], workspace: "none",
    tools: { list_events: { approval: true, broker: BROKER_OPERATION } } }] })[0];
  let grants = 0;
  const backend = { assertReady: async () => "sha256:" + "a".repeat(64), mcp: async (_image: string, req: any, _workspace: any, grant?: any) => {
    if (req.action === "list") { assert.equal(grant, undefined); return [{ name: "list_events", description: "x", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }]; }
    grants++;
    return JSON.stringify(await grant.exchange({ operation: BROKER_OPERATION, arguments: req.arguments }));
  } };
  await assert.rejects(connectServer(policy, backend), SandboxFatalError);
  const tools = await connectServer(policy, backend, gateway);
  mode = "normal";
  setApprovalHandler(async () => false);
  received = undefined;
  await assert.rejects(tools[0].run(valid.arguments), /не подтверждено/);
  await assert.rejects(tools[0].run({ ...valid.arguments, approved: true }));
  assert.equal(grants, 0);
  setApprovalHandler(async ({ details }) => { assert.match(details, /calendar.list_events/); assert.match(details, /2026-11-28/); return true; });
  assert.match(await tools[0].run(valid.arguments), /Lecture/);
  assert.equal(grants, 1);
  assert.equal(proxyRequests, 0, "Коннектор не наследует HTTP_PROXY/ALL_PROXY");
  console.log("✓ Брокер: точная операция/аргументы, одноразовое право, подтверждение, лимиты HTTP, запрет redirect и утечки токена");
} finally {
  setApprovalHandler(async () => false);
  for (const [key, value] of previousProxyEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await api.stop(true); await proxy.stop(true);
}
