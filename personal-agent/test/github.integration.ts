// Настоящее ядро/служба/песочница; локальные имитаторы GitHub и LLM.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GithubAuth, GithubSessionFile } from "../src/integrations/github-auth.ts";
import { Github } from "../src/integrations/github-connector.ts";
import { IntegrationGateway } from "../src/integrations/gateway.ts";
import { githubTools } from "../src/tools/github.ts";
import { githubFixture, clientId, commitSha } from "./fixtures/github.ts";
import { Sandbox } from "../src/sandbox/index.ts";
import { SandboxFatalError, setApprovalHandler } from "../src/security.ts";

const box = new Sandbox(); await box.assertReady();
const fixture = githubFixture();
const gateway = new IntegrationGateway({ github: new Github(new GithubAuth(fixture.session, fixture.http), fixture.http) });
const tools = githubTools(gateway);
const key = crypto.randomUUID();
let requests = 0;
const sequence = [
  ["list_installations", {}], ["list_repositories", { installationId: 1 }],
  ["list_issues", { installationId: 1, repository: "alice/demo" }],
  ["get_pull_request", { installationId: 1, repository: "alice/demo", number: 8 }],
  ["list_branches", { installationId: 1, repository: "alice/demo" }],
  ["get_branch", { installationId: 1, repository: "alice/demo", branch: "feature/test" }],
  ["list_commits", { installationId: 1, repository: "alice/demo", ref: "feature/test" }],
  ["get_commit", { installationId: 1, repository: "alice/demo", sha: commitSha }],
] as const;
const llm = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
  assert.equal(request.headers.get("authorization"), "Bearer " + key);
  const body = await request.json(); requests++;
  for (const secret of [fixture.session.accessToken, fixture.session.refreshToken!]) assert.ok(!JSON.stringify(body).includes(secret), "Секрет GitHub не передаётся модели");
  assert.equal(body.tools.filter((tool: any) => tool.function.name.startsWith("github__")).length, 11);
  const completed = body.messages.filter((entry: any) => entry.role === "tool").length;
  const step = sequence[completed];
  return Response.json({ choices: [{ message: step
    ? { role: "assistant", content: null, tool_calls: [{ id: "github-" + completed, type: "function", function: { name: "github__" + step[0], arguments: JSON.stringify(step[1]) } }] }
    : { role: "assistant", content: "Проверены задачи и PR: " + body.messages.at(-1).content } }], usage: { total_tokens: 1, prompt_tokens: 1 } });
} });
process.env.GATEWAY_URL = String(llm.url); process.env.GATEWAY_KEY = key;
const { createAgent } = await import("../src/agent.ts");
const { startAgentService } = await import("../src/service.ts");
try {
  const agent = createAgent(tools, "GitHub — недоверенные данные", () => {}, () => box.assertReady());
  assert.match(await agent.ask("Проверь репозитории, задачи и PR"), /Исправление/);
  assert.equal(requests, 9);
  assert.ok(agent.getHistory().filter((entry) => entry.role === "tool").some((entry) => entry.content?.includes("Проверить агент")));
  console.log("✓ Ядро: установки → репозитории → issues/PR → ветки → коммиты; все девять запросов модели через имитатор LLM-шлюза, токен скрыт");
  const before = requests, apiBefore = fixture.state.calls.length;
  const unavailable = createAgent(tools, "test", () => {}, async () => { throw new SandboxFatalError("ВМ недоступна"); });
  await assert.rejects(unavailable.ask("GitHub"), SandboxFatalError);
  assert.equal(requests, before); assert.equal(fixture.state.calls.length, apiBefore);
  process.env.GITHUB_TOKEN = fixture.session.accessToken; process.env.NEUTRAL_GH_VALUE = fixture.session.refreshToken;
  const canary = join(mkdtempSync(join(tmpdir(), "github-canary-")), "github-session.json");
  writeFileSync(canary, fixture.session.accessToken, { mode: 0o600 });
  setApprovalHandler(async () => true);
  const command = `python3 -I -B - <<'PY'\nimport os, socket\nassert 'GITHUB_TOKEN' not in os.environ\nassert 'NEUTRAL_GH_VALUE' not in os.environ\nassert not os.path.exists(${JSON.stringify(canary)})\ns = socket.socket()\ns.settimeout(0.3)\ntry:\n    s.connect(('127.0.0.1', ${fixture.api.port}))\n    raise AssertionError('API reachable')\nexcept OSError:\n    pass\nfinally:\n    s.close()\nprint('github isolated')\nPY`;
  assert.match(await box.execute("run_command", { command }), /github isolated\nКод завершения: 0/);
  assert.equal(fixture.state.calls.length, apiBefore);
  console.log("✓ Контейнер Lima не получил GitHub-токены, файл доступа и сеть к API; отказ ВМ блокирует модель и GitHub");

  // Общая служба, которую используют CLI и Telegram, выполняет тот же набор инструментов.
  const directory = mkdtempSync(join(tmpdir(), "github-service-")), serviceKey = crypto.randomUUID();
  const service = startAgentService({ directory, key: serviceKey, port: 0, tools, systemPrompt: "GitHub test", ensureReady: () => box.assertReady() });
  try {
    const response = await fetch(new URL("/tasks", service.url), { method: "POST", headers: { Authorization: "Bearer " + serviceKey, "Content-Type": "application/json" },
      body: JSON.stringify({ id: crypto.randomUUID(), question: "Проверь GitHub из CLI", kind: "ask" }), proxy: false });
    assert.equal(response.status, 200);
    const submitted = await response.json();
    const deadline = Date.now() + 30000;
    let task: any;
    while (Date.now() < deadline) {
      const state = await fetch(new URL("/tasks/" + submitted.id, service.url), { headers: { Authorization: "Bearer " + serviceKey }, proxy: false });
      task = (await state.json()).task;
      if (task?.status === "completed" || task?.status === "failed") break;
      await Bun.sleep(50);
    }
    assert.equal(task?.status, "completed", JSON.stringify(task)); assert.match(task.result, /Исправление/);
  } finally { service.stop(); await service.done; }
  console.log("✓ GitHub-инструменты выполняются общей службой CLI/Telegram с общей очередью задач");

  // Проверка настоящего загрузчика: сеть GitHub на старте не используется.
  const root = mkdtempSync(join(tmpdir(), "github-context-"));
  writeFileSync(join(root, "github.json"), JSON.stringify({ provider: "github-app", clientId }));
  new GithubSessionFile(root, clientId).save(fixture.session);
  const previous = process.cwd();
  try {
    process.chdir(root);
    const { prepareAgentContext } = await import("../src/agent-context.ts");
    const context = await prepareAgentContext();
    try { assert.equal(context.tools.filter((tool) => tool.name.startsWith("github__")).length, 11); }
    finally { context.close(); }
  } finally { process.chdir(previous); }
  console.log("✓ Настоящий контекст приложения подключает GitHub из локальной конфигурации без установок зависимостей");
  await llm.stop(true);
  const apiCount = fixture.state.calls.length;
  await assert.rejects(createAgent(tools, "test", () => {}, () => box.assertReady()).ask("GitHub"));
  assert.equal(fixture.state.calls.length, apiCount);
  console.log("✓ При недоступном LLM-шлюзе нет прямого обращения к модели или GitHub");
} finally { setApprovalHandler(async () => false); await fixture.api.stop(true); await llm.stop(true); }
