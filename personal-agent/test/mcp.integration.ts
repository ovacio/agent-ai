// Настоящий stdio, настоящие серверы и враждебные процессы внутри отдельной ВМ.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Sandbox, runLima, VM, type McpRequest, type WorkspaceAccess } from "../src/sandbox/index.ts";
import { connectAllMcp, connectServer, stopAllMcp } from "../src/tools/mcp.ts";
import { SandboxFatalError, setApprovalHandler } from "../src/security.ts";
import { parseMcpPolicies } from "../src/sandbox/mcp-policy.ts";
import { BROKER_OPERATION, IntegrationGateway } from "../src/integrations/gateway.ts";

const base = new Sandbox();
const image = await base.assertReady();
const probeImage = await base.assertReady("personal-agent-mcp-probe:local");
const marker = "mcp-test-" + crypto.randomUUID();
await base.execute("write_file", { path: marker, content: "marker" });
const hostCanary = join(mkdtempSync(join(tmpdir(), "mcp-private-")), "secret");
writeFileSync(hostCanary, crypto.randomUUID(), { mode: 0o600 });
const secret = crypto.randomUUID();
for (const key of ["GIGACHAT_CREDENTIALS", "LITELLM_MASTER_KEY", "AWS_SECRET_ACCESS_KEY", "INNOCENT_VARIABLE", "HTTPS_PROXY", "SSH_AUTH_SOCK", "NEUTRAL_NAME"]) process.env[key] = crypto.randomUUID();
process.env.GATEWAY_KEY = secret;
const connectorToken = crypto.randomUUID();
process.env.CONNECTOR_TOKEN = connectorToken;
let apiRequests = 0;
const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
  apiRequests++;
  assert.equal(request.method, "GET");
  assert.equal(new URL(request.url).pathname + new URL(request.url).search, "/calendar/events?date=2026-11-28");
  assert.equal(request.headers.get("authorization"), "Bearer " + connectorToken);
  return Response.json({ events: [{ id: "lecture", title: "MCP test", start: "12:00", end: "13:00" }] });
} });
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
  command: ["/usr/local/bin/python3", "-I", "-B", "/opt/mcp-probe.py", mode, marker, hostCanary, String(api.port)],
  allowedTools: ["probe"], action, tool: "probe", arguments: {},
});
const probe = (mode: string, workspace: WorkspaceAccess = "none", box = new Sandbox()) => box.mcp(probeImage, probeRequest(mode), workspace);
async function noContainers() {
  const remaining = await runLima(["shell", "--start=false", "--preserve-env=false", "--workdir=/", VM,
    "sudo", "-n", "docker", "--host", "unix:///var/run/docker.sock", "ps", "--all", "--quiet", "--filter", "label=personal-agent.sandbox=true"]);
  assert.equal(remaining.code, 0);
  assert.equal(remaining.stdout.trim(), "", "Контейнеры MCP удалены");
}
async function pass(label: string, test: () => Promise<void>) {
  await test();
  await noContainers();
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
    for (const mode of ["bad-json", "wrong-version", "bad-server-info", "duplicate-key", "invalid-utf8", "wrong-id", "both-result-error", "bad-error", "bad-result", "bad-server-request", "duplicates", "cursor", "pages", "crash", "raw-bad-envelope"]) {
      const box = new Sandbox();
      await assert.rejects(probe(mode, "none", box), SandboxFatalError);
      await assert.rejects(box.execute("read_file", { path: marker }), SandboxFatalError);
    }
    await assert.rejects(new Sandbox().mcp(probeImage, { ...probeRequest("normal"), tool: "not-allowed" }), SandboxFatalError);
  });
  await pass("Согласование поддержанной версии, корректная пагинация и удаление фонового процесса", async () => {
    for (const mode of ["older-version", "pagination", "background"]) assert.equal(await probe(mode), "ok");
  });
  await pass("Переполнение stdout/stderr MCP завершается удалением контейнера", async () => {
    for (const mode of ["flood", "stderr-flood", "shutdown-flood", "messages", "large-result", "duplicate-response"]) await assert.rejects(probe(mode), SandboxFatalError);
  });
  await pass("Обычная ошибка MCP-инструмента возвращается без отключения защиты", async () => {
    const box = new Sandbox();
    await assert.rejects(probe("tool-error", "none", box), /expected tool error/);
    assert.equal(await box.assertReady(), image);
  });
  await pass("Зависший MCP-сервер остановлен по сроку исполнения", async () => {
    const start = Date.now();
    for (const mode of ["initialize-hang", "list-hang", "hang"]) await assert.rejects(probe(mode), SandboxFatalError);
    assert.ok(Date.now() - start < 45000);
  });

  const policy = (mode: string, workspace: WorkspaceAccess, approval: boolean, broker = false) => parseMcpPolicies({ servers: [{
    name: "probe", image: "personal-agent-mcp-probe:local", command: probeRequest(mode).command, workspace,
    tools: { probe: { approval, ...(broker ? { broker: BROKER_OPERATION } : {}) } },
  }] })[0];
  await pass("Discovery не пишет; approved модели не заменяет точное подтверждение; read-write выдаётся после согласия", async () => {
    await assert.rejects(connectServer(policy("discovery-write", "read-write", true), new Sandbox()), SandboxFatalError);
    assert.match(await base.execute("read_file", { path: marker }), /marker/);
    const [write] = await connectServer(policy("write", "read-write", true), new Sandbox());
    setApprovalHandler(async () => false);
    await assert.rejects(write.run({ approved: true }), /не подтверждено/);
    assert.match(await base.execute("read_file", { path: marker }), /marker/);
    let seen = "";
    setApprovalHandler(async ({ action, details }) => { seen = action + details; return true; });
    assert.equal(await write.run({ exact: "operation", approved: false }), "isolated write");
    assert.match(seen, /MCP probe \/ probe/);
    assert.ok(seen.includes('{"arguments":{"exact":"operation","approved":false}}'));
    assert.match(await base.execute("read_file", { path: marker }), /approved write/);
    setApprovalHandler(async () => false);
  });
  await pass("MCP без сети и токена получает календарь через брокер; другая операция, аргументы и повтор запрещены", async () => {
    const integrations = new IntegrationGateway({ origin: String(api.url), token: connectorToken });
    const [read] = await connectServer(policy("broker", "none", false, true), new Sandbox(), integrations);
    assert.equal(apiRequests, 0, "Discovery не обращается к API");
    const result = await read.run({ date: "2026-11-28" });
    assert.equal(JSON.parse(result).events[0].title, "MCP test");
    assert.ok(!result.includes(connectorToken));
    assert.equal(apiRequests, 1, "Только конкретное чтение прошло через ядро");
    assert.equal(requests, 0, "Брокер не обращается к модели");
    const [forged] = await connectServer(policy("raw-broker", "none", false, true), new Sandbox(), integrations);
    assert.equal(JSON.parse(await forged.run({ date: "2026-11-28" })).events[0].id, "lecture");
    assert.equal(apiRequests, 2, "Даже обход адаптера не обходит разрешения доверенного ядра");
  });
  await pass("Зависший брокер отменяется при завершении настоящего MCP-контейнера", async () => {
    const box = new Sandbox();
    let cancelled: AbortSignal | undefined;
    const expected = { date: "2026-11-28" };
    const request = { ...probeRequest("broker"), arguments: expected };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = Date.now();
    try {
      await assert.rejects(Promise.race([
        box.mcp(probeImage, request, "none", { operation: BROKER_OPERATION, exchange: async (value, signal) => {
          const data = value as any;
          if (data?.operation !== BROKER_OPERATION || JSON.stringify(data.arguments) !== JSON.stringify(expected)) throw new Error("denied");
          cancelled = signal;
          return new Promise(() => {}); // Коннектор намеренно игнорирует даже отмену.
        } }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Транспорт удерживается зависшим брокером")), 12000); }),
      ]), SandboxFatalError);
      assert.equal(cancelled?.aborted, true);
      assert.ok(Date.now() - start < 12000);
      await assert.rejects(box.execute("read_file", { path: marker }), SandboxFatalError);
    } finally { clearTimeout(timer); }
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
  await pass("CLI подключает подготовленные MCP без установок и выходит без запроса модели", async () => {
    const before = requests;
    const cli = Bun.spawn([process.execPath, "--no-env-file", "src/cli.ts"], {
      env: { HOME: homedir(), PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        GATEWAY_URL: String(gateway.url), GATEWAY_KEY: crypto.randomUUID() },
      stdin: new Blob(["/exit\n"]), stdout: "pipe", stderr: "pipe", timeout: 30000,
    });
    const [stdout, stderr, code] = await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited]);
    assert.equal(code, 0, stdout + stderr);
    assert.match(stdout, /MCP: time/);
    assert.match(stdout, /MCP: everything/);
    assert.equal(requests, before);
  });
  await pass("Отсутствующий образ блокирует модель, compaction и дальнейшее исполнение", async () => {
    const before = requests;
    const missing = new Sandbox();
    const { createAgent } = await import("../src/agent.ts");
    const agent = createAgent([{ ...tools[0], ensureReady: () => missing.assertReady("missing-" + crypto.randomUUID() + ":local") }], "test");
    await assert.rejects(agent.ask("test"), SandboxFatalError);
    await assert.rejects(agent.compact(), SandboxFatalError);
    await assert.rejects(missing.execute("run_command", { command: "echo bypass" }), SandboxFatalError);
    assert.equal(requests, before);
  });

  await noContainers();
  console.log("✓ MCP: настоящие серверы, изоляция, отказы и работа ядра через шлюз проверены");
} finally {
  stopAllMcp();
  setApprovalHandler(async () => false);
  await gateway.stop(true);
  await api.stop(true);
}
