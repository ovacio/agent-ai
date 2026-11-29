// Настоящие LiteLLM + PostgreSQL, имитируется только внешний провайдер.
// Отдельный Compose project/volume, случайные ключи, никакого gateway.env.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const master = "sk-" + crypto.randomUUID();
const project = "agent-gateway-test-" + crypto.randomUUID().slice(0, 8);
const env = { PATH: process.env.PATH!, HOME: process.env.HOME!,
  TEST_MASTER_KEY: master, TEST_PROVIDER_KEY: "sk-" + crypto.randomUUID(), TEST_DB_PASSWORD: crypto.randomUUID() };
const compose = ["docker", "compose", "--project-name", project, "--file", "compose.gateway-test.yaml"];
let origin = "";
let relay: ReturnType<typeof Bun.serve> | undefined;
async function command(args: string[], input?: string) {
  const proc = Bun.spawn(args, { cwd, env, stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe", timeout: 180000 });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error("Сбой команды " + args.slice(0, 2).join(" ") + ": " + stderr.slice(-3000).replaceAll(master, "[redacted]"));
  return stdout.trim();
}
async function sql(query: string) {
  return command([...compose, "exec", "-T", "db", "psql", "-v", "ON_ERROR_STOP=1", "-U", "litellm", "-d", "litellm", "-At"], query);
}
async function api(path: string, key: string, body?: object) {
  return exchange(path, "Bearer " + key, body);
}
// Docker Desktop не публикует порт internal network. Управляем тестом через
// docker exec: ни провайдеру, ни тестовому шлюзу внешняя сеть не выдаётся.
const requestScript = `import json, sys, urllib.request, urllib.error
data=json.load(sys.stdin)
assert data['path'].startswith('/') and not data['path'].startswith('//')
opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
request=urllib.request.Request('http://127.0.0.1:4000'+data['path'],
    data=json.dumps(data['body']).encode() if data.get('body') is not None else None,
    headers={'Authorization':data['authorization'], 'Content-Type':'application/json'})
try:
    with opener.open(request,timeout=15) as response:
        print(json.dumps({'status':response.status, 'data':json.loads(response.read())}))
except urllib.error.HTTPError as error:
    print(json.dumps({'status':error.code, 'data':json.loads(error.read())}))
`;
async function exchange(path: string, authorization: string, body?: object): Promise<{ status: number; data: any }> {
  const result = await command([...compose, "exec", "-T", "gateway", "python", "-c", requestScript], JSON.stringify({ path, authorization, body }));
  return JSON.parse(result);
}
async function until(label: string, test: () => Promise<boolean>, seconds = 60) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    try { if (await test()) return; } catch { /* Сервис/фоновые записи ещё готовятся. */ }
    await Bun.sleep(1000);
  }
  throw new Error("Не дождались: " + label);
}
async function key(options: object = {}) {
  const result = await api("/key/generate", master, { models: ["main", "cheap", "backup", "embeddings"],
    key_type: "llm_api", ...options });
  assert.equal(result.status, 200, "Создание тестового ключа");
  assert.equal(typeof result.data.key, "string");
  return result.data.key as string;
}
const body = (model: string, content = "private-test-" + crypto.randomUUID()) => ({ model, messages: [{ role: "user", content }] });
async function providerCalls(): Promise<{ model: string; path: string }[]> {
  const data = await command([...compose, "exec", "-T", "provider", "python", "-c",
    "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8080/stats').read().decode())"]);
  return JSON.parse(data).calls;
}

try {
  console.log("Запуск изолированного LiteLLM, PostgreSQL и имитатора (без скачивания образов)...");
  await command([...compose, "up", "-d", "--pull", "never"]);
  await until("LiteLLM readiness", async () => (await api("/health/readiness", master)).status === 200, 120);
  relay = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (!["/v1/chat/completions", "/v1/embeddings", "/v1/models"].includes(path)) return new Response(null, { status: 404 });
    try {
      const response = await exchange(path, request.headers.get("authorization") || "", request.method === "POST" ? await request.json() : undefined);
      return Response.json(response.data, { status: response.status });
    } catch { return Response.json({ error: { message: "Test gateway unavailable" } }, { status: 503 }); }
  } });
  origin = String(relay.url).replace(/\/$/, "");
  const token = await key();
  const beforeInvalid = (await providerCalls()).length;
  assert.equal((await api("/v1/chat/completions", "sk-invalid", body("main"))).status, 401);
  assert.equal((await providerCalls()).length, beforeInvalid);
  console.log("✓ Неверный ключ отклонён до обращения к провайдеру");

  process.env.GATEWAY_URL = origin;
  process.env.GATEWAY_KEY = token;
  const { askModel, embedTexts, listGatewayModels } = await import("../src/llm.ts");
  const { compactHistory } = await import("../src/compact.ts");
  const { config } = await import("../src/config.ts");
  assert.deepEqual((await listGatewayModels()).sort(), ["backup", "cheap", "embeddings", "main"]);
  const defaults = (await api("/key/info?key=" + encodeURIComponent(token), master)).data.info;
  assert.equal(defaults.max_budget, 1);
  assert.equal(defaults.budget_duration, "30d");
  assert.equal(defaults.tpm_limit, 60000);
  assert.equal(defaults.max_parallel_requests, 1);
  assert.equal((await askModel([{ role: "user", content: "private-test-chat" }], [])).tokens, 15);
  config.keepMessages = 1;
  const history = await compactHistory([{ role: "system", content: "" }, { role: "user", content: "private-test-old" }, { role: "user", content: "recent" }]);
  assert.match(history[0].content!, /mock:cheap/);
  assert.deepEqual(await embedTexts(["private-test-vector"]), { vectors: [[1, 0, 0]], tokens: 8 });
  assert.match((await askModel([{ role: "user", content: "force-fallback" }], [])).message.content!, /mock:backup/);
  const calls = await providerCalls();
  assert.deepEqual(calls.map((x) => x.model), ["main", "cheap", "embeddings", "main", "backup"]);
  console.log("✓ Реальный шлюз: чат → main, compaction → cheap, векторы → embeddings, сбой main → backup");

  const budgetKey = await key({ max_budget: 0.0001 });
  const paid = await api("/v1/chat/completions", budgetKey, body("cheap"));
  assert.equal(paid.status, 200);
  assert.equal(paid.data.usage.total_tokens, 15);
  await until("учёт расхода тестового ключа", async () => {
    const info = await api("/key/info?key=" + encodeURIComponent(budgetKey), master);
    return info.status === 200 && info.data.info.spend >= 0.00019;
  });
  const beforeBudget = (await providerCalls()).length;
  const denied = await api("/v1/chat/completions", budgetKey, body("cheap"));
  assert.equal(denied.status, 422); // BudgetExceededError в закреплённой версии LiteLLM.
  assert.match(JSON.stringify(denied.data), /budget/i);
  assert.equal((await providerCalls()).length, beforeBudget);
  console.log("✓ Искусственный расход $0.0002 превысил бюджет $0.0001: следующий запрос заблокирован до провайдера");

  const limited = await key({ rpm_limit: 1 });
  assert.equal((await api("/v1/chat/completions", limited, body("cheap"))).status, 200);
  const beforeRateLimit = (await providerCalls()).length;
  assert.equal((await api("/v1/chat/completions", limited, body("cheap"))).status, 429);
  assert.equal((await providerCalls()).length, beforeRateLimit);
  console.log("✓ RPM=1: повторный запрос заблокирован с HTTP 429");

  await until("записи расхода PostgreSQL", async () => Number(await sql('SELECT count(*) FROM "LiteLLM_SpendLogs" WHERE total_tokens > 0;')) === 6);
  assert.equal(await sql('SELECT sum(total_tokens) FROM "LiteLLM_SpendLogs" WHERE total_tokens > 0;'), "83");
  assert.equal(await sql('SELECT sum(prompt_tokens), sum(completion_tokens) FROM "LiteLLM_SpendLogs" WHERE total_tokens > 0;'), "58|25");
  const saved = await sql('SELECT row_to_json(t) FROM "LiteLLM_SpendLogs" t;');
  assert.ok(!saved.includes("private-test-"), "Тексты не должны сохраняться в spend logs");
  assert.ok(!saved.includes(token) && !saved.includes(master), "В logs нет исходных ключей");
  assert.match(await sql('SELECT count(*) FROM "LiteLLM_SpendLogs" WHERE spend > 0;'), /^[1-9]/);
  const metric = await sql(readFileSync(new URL("../gateway/tokens-per-hour.sql", import.meta.url), "utf8"));
  for (const route of ["main", "cheap", "embeddings"]) assert.ok(metric.includes(route), metric);
  console.log("✓ PostgreSQL: 6 успешных запросов, 83 токена, стоимость; тексты и ключи не сохранены");
  console.log("✓ Метрика gateway_tokens_per_hour: SQL выполняется и включает эмбеддинги");
  const logs = await command([...compose, "logs", "--no-log-prefix", "gateway"]);
  const structured = logs.split("\n").some((line) => {
    try { const item = JSON.parse(line); return item.level && item.message; } catch { return false; }
  });
  assert.ok(structured, "LiteLLM пишет структурированные JSON-логи");
  console.log("✓ Структурированные JSON-логи сервиса подтверждены");
  await command([...compose, "stop", "gateway"]);
  const count = (await providerCalls()).length;
  await assert.rejects(askModel([{ role: "user", content: "no fallback" }], []), /недоступен/);
  await assert.rejects(embedTexts(["no fallback"]), /недоступен/);
  assert.equal((await providerCalls()).length, count);
  console.log("✓ При остановке шлюза чат и эмбеддинги не обращаются к провайдеру напрямую");
} catch (error) {
  const logs = await command([...compose, "logs", "--tail", "20", "gateway"]);
  console.error(logs.replaceAll(master, "[test-key]").replaceAll(env.TEST_PROVIDER_KEY, "[test-provider-key]").replaceAll(env.TEST_DB_PASSWORD, "[test-db-password]"));
  throw error;
} finally {
  await relay?.stop(true);
  // Только ресурсы с уникальным именем ЭТОГО теста, рабочий llm-gateway не затрагивается.
  await command([...compose, "down", "--volumes", "--remove-orphans"]);
  console.log("Тестовые контейнеры и временная база удалены.");
}
