// Настоящий stdio, настоящие серверы и враждебные процессы внутри отдельной ВМ.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sandbox, runLima, VM, type McpRequest, type WorkspaceAccess } from "../src/sandbox/index.ts";
import { connectAllMcp, stopAllMcp } from "../src/tools/mcp.ts";
import { SandboxFatalError } from "../src/security.ts";

const base = new Sandbox();
const image = await base.assertReady();
const fixture = readFileSync(new URL("./fixtures/mcp-probe.py", import.meta.url), "utf8");
const marker = "mcp-test-" + crypto.randomUUID();
await base.execute("write_file", { path: marker, content: "marker" });
const hostCanary = join(mkdtempSync(join(tmpdir(), "mcp-private-")), "secret");
writeFileSync(hostCanary, crypto.randomUUID(), { mode: 0o600 });
const secret = crypto.randomUUID();
for (const key of ["GATEWAY_KEY", "GIGACHAT_CREDENTIALS", "LITELLM_MASTER_KEY", "AWS_SECRET_ACCESS_KEY", "INNOCENT_VARIABLE", "HTTPS_PROXY", "SSH_AUTH_SOCK"]) process.env[key] = secret;
let requests = 0;
let agentMode = false;
const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  requests++;
  assert.ok(agentMode, "Запросы серверов не должны доходить до шлюза");
  assert.equal(request.headers.get("authorization"), "Bearer " + secret);
  const body = await request.json();
  const message = body.messages.at(-1).role === "user"
    ? { role: "assistant", content: null, tool_calls: [{ id: "sum", type: "function", function: { name: "everything__get-sum", arguments: '{"a":20,"b":22}' } }] }
    : { role: "assistant", content: "42" };
  return Response.json({ choices: [{ message }], usage: { total_tokens: 1 } });
} });
process.env.GATEWAY_URL = String(gateway.url);

const probeRequest = (mode: string, action: "list" | "call" = "call"): McpRequest => ({
  command: ["/usr/local/bin/python3", "-I", "-B", "-c", fixture, mode, marker, hostCanary],
  allowedTools: ["probe"], action, tool: "probe", arguments: {},
});
const probe = (mode: string, workspace: WorkspaceAccess = "none", box = new Sandbox()) => box.mcp(image, probeRequest(mode), workspace);
async function pass(label: string, test: () => Promise<void>) {
  await test();
  console.log("✓ " + label);
}

try {
  await pass("MCP не наследует секреты, не видит хост, сеть и рабочую папку по умолчанию", async () => {
    assert.equal(await probe("isolation"), "isolated isolation");
    assert.equal(await probe("read-only", "read-only"), "isolated read-only");
  });
  await pass("Запросы sampling, elicitation, roots и tools к клиенту отклоняются без API-вызовов", async () => {
    assert.equal(await probe("callbacks"), "callbacks denied");
    assert.equal(requests, 0);
  });
  await pass("Некорректный протокол, каталог и пагинация останавливают исполнение", async () => {
    for (const mode of ["bad-json", "wrong-version", "duplicates", "cursor"]) {
      const box = new Sandbox();
      await assert.rejects(probe(mode, "none", box), SandboxFatalError);
      await assert.rejects(box.execute("read_file", { path: marker }), SandboxFatalError);
    }
    await assert.rejects(new Sandbox().mcp(image, { ...probeRequest("normal"), tool: "not-allowed" }), SandboxFatalError);
  });
  await pass("Переполнение stdout/stderr MCP завершается удалением контейнера", async () => {
    for (const mode of ["flood", "stderr-flood"]) await assert.rejects(probe(mode), SandboxFatalError);
  });
  await pass("Обычная ошибка MCP-инструмента возвращается без отключения защиты", async () => {
    const box = new Sandbox();
    await assert.rejects(probe("tool-error", "none", box), /expected tool error/);
    assert.equal(await box.assertReady(), image);
  });
  await pass("Зависший MCP-сервер остановлен по сроку исполнения", async () => {
    const start = Date.now();
    await assert.rejects(probe("hang"), SandboxFatalError);
    assert.ok(Date.now() - start < 45000);
  });

  const tools = await connectAllMcp(() => {}, new Sandbox());
  const tool = (name: string) => {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool, name);
    return tool;
  };
  await pass("Настоящие time и everything работают через одноразовые контейнеры", async () => {
    assert.equal(tools.length, 5);
    assert.ok(!tools.some((t) => /get-env|sampling|elicitation|gzip/.test(t.name)));
    assert.equal(await tool("everything__echo").run({ message: "sandbox" }), "Echo: sandbox");
    assert.ok((await tool("everything__get-sum").run({ a: 20, b: 22 })).includes("42"));
    assert.equal(JSON.parse(await tool("time__get_current_time").run({ timezone: "Asia/Tomsk" })).timezone, "Asia/Tomsk");
    assert.ok((await tool("time__convert_time").run({ source_timezone: "UTC", time: "12:00", target_timezone: "Asia/Tomsk" })).includes("19:00"));
    assert.equal(JSON.parse(await tool("time__get_time_ago").run({ timezone: "UTC", hours_ago: 1 })).timezone, "UTC");
    await assert.rejects(tool("time__get_current_time").run({ timezone: "not-a-timezone" }));
  });
  assert.equal(requests, 0, "MCP не вызывал API или шлюз");
  await pass("Ядро вызывает MCP-инструмент; оба запроса модели идут только в шлюз", async () => {
    agentMode = true;
    const { createAgent } = await import("../src/agent.ts");
    const agent = createAgent(tools, "test");
    assert.equal(await agent.ask("сложи 20 и 22"), "42");
    assert.equal(requests, 2);
    assert.ok(agent.getHistory().some((m) => m.role === "tool" && m.content?.includes("42")));
  });

  const remaining = await runLima(["shell", "--start=false", "--preserve-env=false", "--workdir=/", VM,
    "sudo", "-n", "docker", "--host", "unix:///var/run/docker.sock", "ps", "--all", "--quiet", "--filter", "label=personal-agent.sandbox=true"]);
  assert.equal(remaining.code, 0);
  assert.equal(remaining.stdout.trim(), "", "Контейнеры MCP удалены");
  console.log("✓ MCP: настоящие серверы, изоляция, отказы и работа ядра через шлюз проверены");
} finally {
  stopAllMcp();
  await gateway.stop(true);
}
