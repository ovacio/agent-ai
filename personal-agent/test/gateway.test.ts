// Локальный HTTP-сервер проверяет контракт клиента без ключей провайдера.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.WORKSPACE = mkdtempSync(join(tmpdir(), "gateway-test-"));
process.env.GATEWAY_KEY = crypto.randomUUID();
process.env.GATEWAY_TIMEOUT_MS = "2000";
const requests: { path: string; model: string }[] = [];
let reply = () => Response.json({
  choices: [{ message: { role: "assistant", content: "ответ" } }],
  usage: { total_tokens: 15, prompt_tokens: 10 },
});
let stall = false;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    assert.equal(request.headers.get("authorization"), "Bearer " + process.env.GATEWAY_KEY);
    const body = await request.json();
    requests.push({ path: new URL(request.url).pathname, model: body.model });
    if (stall) await Bun.sleep(100);
    return reply();
  },
});
process.env.GATEWAY_URL = new URL("proxy/v1/", server.url).href;
const { askModel } = await import("../src/llm.ts");
const { config } = await import("../src/config.ts");
const { compactHistory } = await import("../src/compact.ts");
const message = { role: "user", content: "пример" };
try {
  assert.equal((await askModel([message], [])).tokens, 15);
  config.keepMessages = 1;
  await compactHistory([{ role: "system", content: "" }, message, message]);
  assert.deepEqual(requests, [
    { path: "/proxy/v1/chat/completions", model: config.model },
    { path: "/proxy/v1/chat/completions", model: config.compactModel },
  ]);
  const localGateway = config.gatewayUrl;
  config.gatewayUrl = "https://api.giga.chat";
  await assert.rejects(askModel([message], []), /Прямые вызовы внешних API запрещены/);
  assert.equal(requests.length, 2, "Прямой вызов провайдера не отправлен");
  config.gatewayUrl = localGateway;
  reply = () => new Response(null, { status: 307, headers: { location: "https://api.giga.chat/v1/chat/completions" } });
  await assert.rejects(askModel([message], []), /недоступен/);
  reply = () => new Response("{");
  await assert.rejects(askModel([message], []), /JSON/);
  reply = () => Response.json({});
  await assert.rejects(askModel([message], []), /сообщение/);
  for (const [status, expected] of [[401, /ключ/], [429, /лимит/], [503, /недоступен/]] as const) {
    reply = () => new Response("private details", { status });
    await assert.rejects(askModel([message], []), expected);
  }
  reply = () => Response.json({ error: { message: "Budget exceeded" } }, { status: 400 });
  await assert.rejects(askModel([message], []), /Исчерпан бюджет/);
  stall = true;
  config.gatewayTimeoutMs = 20;
  await assert.rejects(askModel([message], []), /время ожидания/);
} finally {
  await server.stop(true);
}
config.gatewayTimeoutMs = 2000;
await assert.rejects(askModel([message], []), /недоступен/);
console.log("✓ Клиент шлюза, маршруты, учёт токенов и ошибки");
