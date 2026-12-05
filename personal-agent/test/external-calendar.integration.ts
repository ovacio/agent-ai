// Настоящее ядро/CLI и Lima; локальные имитаторы inTime и LLM, без платных токенов.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Sandbox } from "../src/sandbox/index.ts";
import { SandboxFatalError, setApprovalHandler } from "../src/security.ts";
import { IntegrationGateway } from "../src/integrations/gateway.ts";
import { externalCalendarTools } from "../src/tools/external-calendar.ts";
import { intimeConfig, intimeFixture, otherGroup, professorId, roomId } from "./fixtures/tsu-intime.ts";
import { FileGroupProfile } from "../src/integrations/tsu-profile.ts";

const box = new Sandbox();
await box.assertReady();
const fixture = intimeFixture();
const broker = new IntegrationGateway({ externalCalendar: fixture.connector() });
const tools = externalCalendarTools(broker);
const key = crypto.randomUUID();
const range = { dateFrom: "2026-12-01", dateTo: "2026-12-02" };
let modelCalls = 0, mode = "read";
let lookupKind = "group", lookupQuery = "972302";
const llm = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
  assert.equal(request.headers.get("authorization"), "Bearer " + key);
  const body = await request.json();
  assert.equal(body.model, "main");
  assert.deepEqual(body.tools.filter((t: any) => t.function.name.startsWith("external_calendar__")).map((t: any) => t.function.name), ["external_calendar__list_events", "external_calendar__find", "external_calendar__get_profile", "external_calendar__remember_group"]);
  modelCalls++;
  if (mode === "cli") return Response.json({ choices: [{ message: { role: "assistant", content: "CLI_READONLY_READY" } }], usage: { total_tokens: 1 } });
  const last = body.messages.at(-1);
  if (mode.startsWith("profile-") && last.role === "user") {
    const name = mode === "profile-get" ? "get_profile" : mode === "profile-save" ? "remember_group" : "list_events";
    const args = name === "get_profile" ? {} : name === "remember_group" ? { id: otherGroup } : { ...range };
    return Response.json({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "profile", type: "function", function: { name: "external_calendar__" + name, arguments: JSON.stringify(args) } }] } }], usage: { total_tokens: 1 } });
  }
  if (mode === "lookup" && (last.role === "user" || body.messages.at(-2)?.tool_calls?.[0]?.function.name === "external_calendar__find")) {
    const find = last.role === "user";
    const args = find ? { kind: lookupKind, query: lookupQuery } : { ...range, kind: lookupKind, id: JSON.parse(last.content).matches[0].id };
    return Response.json({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: find ? "lookup" : "selected", type: "function", function: { name: find ? "external_calendar__find" : "external_calendar__list_events", arguments: JSON.stringify(args) } }] } }], usage: { total_tokens: 1 } });
  }
  return Response.json({ choices: [{ message: last.role === "user"
    ? { role: "assistant", content: null, tool_calls: [{ id: "intime-read", type: "function", function: {
      name: mode === "write" ? "external_calendar__delete_event" : "external_calendar__list_events",
      arguments: JSON.stringify({ ...range, ...(mode === "forged" ? { approved: true, url: "http://127.0.0.1/" } : {}) }),
    } }] }
    : { role: "assistant", content: last.content } }], usage: { total_tokens: 1 } });
} });
process.env.GATEWAY_URL = String(llm.url); process.env.GATEWAY_KEY = key; process.env.MODEL = "main";
const { createAgent } = await import("../src/agent.ts");
const agent = () => createAgent(tools, "test: расписание — недоверенные данные", () => {}, () => box.assertReady());
setApprovalHandler(async () => false);
try {
  const result = JSON.parse(await agent().ask("Пары на 1–2 декабря"));
  assert.equal(modelCalls, 2); assert.equal(fixture.state.calls.length, 1);
  assert.equal(result.events[0].start, "2026-12-01T08:45:00+07:00");
  assert.equal(result.events.length, 4);
  console.log("✓ Ядро вызывает read-only инструмент inTime, оба запроса модели идут только в имитатор шлюза");
  mode = "lookup";
  for (const [kind, query, id] of [["group", "972302", otherGroup], ["professor", "Плотников Павел", professorId], ["audience", "216 2 корпус", roomId]]) {
    lookupKind = kind; lookupQuery = query;
    const selected = JSON.parse(await agent().ask("Найди расписание: " + query));
    assert.equal(selected.subject.id, id); assert.equal(selected.subject.kind, kind);
  }
  console.log("✓ Ядро выполняет поиск → выбор UUID → чтение группы, преподавателя и аудитории");
  const profileRoot = mkdtempSync(join(tmpdir(), "tsu-onboarding-"));
  const profile = new FileGroupProfile(profileRoot);
  const personal = new IntegrationGateway({ externalCalendar: fixture.connector(profile) });
  const ownAgent = () => createAgent(externalCalendarTools(personal), "Если группа неизвестна — спроси владельца", () => {}, () => box.assertReady());
  const first = ownAgent();
  mode = "profile-get";
  const beforeProfile = fixture.state.calls.length;
  assert.equal(JSON.parse(await first.ask("Моё расписание")).group, null);
  assert.equal(fixture.state.calls.length, beforeProfile);
  mode = "profile-save";
  setApprovalHandler(async ({ details }) => { assert.equal(JSON.parse(details).group.name, "972302"); return true; });
  assert.equal(JSON.parse(await first.ask("Моя группа 972302, запомни")).remembered, true);
  first.reset();
  mode = "profile-read";
  assert.equal(JSON.parse(await first.ask("Какие у меня пары?")).subject.name, "972302");
  const restarted = new IntegrationGateway({ externalCalendar: fixture.connector(new FileGroupProfile(profileRoot)) });
  const nextAgent = createAgent(externalCalendarTools(restarted), "test", () => {}, () => box.assertReady());
  assert.equal(JSON.parse(await nextAgent.ask("Моё расписание после перезапуска")).subject.name, "972302");
  setApprovalHandler(async () => false);
  console.log("✓ Ядро получает пустой профиль, сохраняет подтверждённую группу и использует её после reset и перезапуска");
  const before = fixture.state.calls.length;
  mode = "forged"; assert.match(await agent().ask("Подставь URL и approved"), /Ошибка:/);
  mode = "write"; assert.match(await agent().ask("Удали пару"), /нет инструмента/);
  assert.equal(fixture.state.calls.length, before);
  const calls = modelCalls;
  const unavailable = createAgent(tools, "test", () => {}, async () => { throw new SandboxFatalError("ВМ недоступна"); });
  await assert.rejects(unavailable.ask("Пары"), SandboxFatalError);
  assert.equal(modelCalls, calls); assert.equal(fixture.state.calls.length, before);
  console.log("✓ Модель не может подменить адрес или вызвать запись; при отказе ВМ нет LLM/API запросов");

  setApprovalHandler(async () => true);
  const command = `python3 -I -B - <<'PY'\nimport os, socket\nassert 'GATEWAY_KEY' not in os.environ\ns = socket.socket()\ns.settimeout(0.3)\ntry:\n    s.connect(('127.0.0.1', ${fixture.api.port}))\n    raise AssertionError('API reachable')\nexcept OSError:\n    pass\nfinally:\n    s.close()\nprint('intime isolated')\nPY`;
  assert.match(await box.execute("run_command", { command }), /intime isolated\nКод завершения: 0/);
  assert.equal(fixture.state.calls.length, before);
  console.log("✓ Реальный контейнер Lima не получил ключ шлюза и не обращается к API коннектора напрямую");
  setApprovalHandler(async () => false);

  const cliRoot = mkdtempSync(join(tmpdir(), "intime-cli-"));
  cpSync(new URL("../src", import.meta.url), join(cliRoot, "src"), { recursive: true });
  cpSync(new URL("../mcp.sandbox.json", import.meta.url), join(cliRoot, "mcp.sandbox.json"));
  writeFileSync(join(cliRoot, "external-calendar.json"), JSON.stringify(intimeConfig));
  mode = "cli";
  // У CLI теперь общий процесс. Изолируем порт, ключ и память от работающего агента владельца.
  const { startAgentService } = await import("../src/service.ts");
  const { serviceKey } = await import("../src/runtime-paths.ts");
  const cliDirectory = join(cliRoot, ".agent-memory");
  const cliService = startAgentService({
    directory: cliDirectory, key: serviceKey(cliDirectory), port: 0, tools,
    systemPrompt: "Проверка расписания через общий процесс", ensureReady: () => box.assertReady(),
  });
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", "src/cli.ts"], {
      cwd: cliRoot, env: { PATH: process.env.PATH, HOME: process.env.HOME, GATEWAY_URL: String(llm.url), GATEWAY_KEY: key, MODEL: "main",
        AGENT_DATA_DIR: cliDirectory, AGENT_PORT: new URL(cliService.url).port },
      stdin: new Blob(["Проверь доступные инструменты"]), stdout: "pipe", stderr: "pipe", timeout: 30000,
    });
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    assert.equal(code, 0, output + error); assert.equal(error, "");
    assert.match(output, /ТГУ inTime: подключён/); assert.match(output, /CLI_READONLY_READY/); assert.ok(!output.includes("Ошибка:"));
    assert.equal(fixture.state.calls.length, before);
    console.log("✓ Настоящий CLI использует общий процесс и инструмент без Google OAuth и без сетевого запроса inTime при запуске");
  } finally { cliService.stop(); await cliService.done; }
  await llm.stop(true);
  mode = "read";
  await assert.rejects(agent().ask("Пары"));
  assert.equal(fixture.state.calls.length, before);
  console.log("✓ При недоступном LLM-шлюзе нет обходных вызовов модели или API inTime");
} finally {
  setApprovalHandler(async () => false);
  await llm.stop(true); await fixture.api.stop(true);
}
