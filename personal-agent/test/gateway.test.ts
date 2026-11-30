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
    if (new URL(request.url).pathname.endsWith("/embeddings")) {
      assert.equal(body.encoding_format, undefined, "GigaChat отклоняет encoding_format");
    }
    requests.push({ path: new URL(request.url).pathname, model: body.model });
    if (stall) await Bun.sleep(100);
    return reply();
  },
});
process.env.GATEWAY_URL = new URL("proxy/v1/", server.url).href;
const { askModel, embedTexts } = await import("../src/llm.ts");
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
  reply = () => Response.json({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }], usage: { total_tokens: 4 } });
  assert.deepEqual(await embedTexts(["один", "два"]), { vectors: [[1, 0], [0, 1]], tokens: 4 });
  assert.deepEqual(requests.at(-1), { path: "/proxy/v1/embeddings", model: "embeddings" });
  for (const data of [[], [{ index: 0, embedding: [] }], [{ index: 1, embedding: [1] }], [{ index: 0, embedding: ["bad"] }]]) {
    reply = () => Response.json({ data, usage: { total_tokens: 1 } });
    await assert.rejects(embedTexts(["текст"]), /эмбеддинги/);
  }
  await assert.rejects(embedTexts([]), /Некорректный пакет/);
  await assert.rejects(embedTexts([""]), /Некорректный пакет/);
  const beforeExternal = requests.length;
  const localGateway = config.gatewayUrl;
  config.gatewayUrl = "https://api.giga.chat";
  await assert.rejects(askModel([message], []), /Прямые вызовы внешних API запрещены/);
  await assert.rejects(embedTexts(["текст"]), /Прямые вызовы внешних API запрещены/);
  assert.equal(requests.length, beforeExternal, "Прямой вызов провайдера не отправлен");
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
    await assert.rejects(embedTexts(["текст"]), expected);
  }
  reply = () => Response.json({ error: { message: "Budget exceeded" } }, { status: 400 });
  await assert.rejects(askModel([message], []), /Исчерпан бюджет/);
  reply = () => Response.json({ error: { message: "Budget has been exceeded!" } }, { status: 422 });
  await assert.rejects(askModel([message], []), /Исчерпан бюджет/);
  await assert.rejects(embedTexts(["текст"]), /Исчерпан бюджет/);
  stall = true;
  config.gatewayTimeoutMs = 20;
  await assert.rejects(askModel([message], []), /время ожидания/);
} finally {
  await server.stop(true);
}
config.gatewayTimeoutMs = 2000;
await assert.rejects(askModel([message], []), /недоступен/);
await assert.rejects(embedTexts(["текст"]), /недоступен/);
console.log("✓ Чат, compaction и эмбеддинги через единый шлюз, учёт токенов и отказы без обхода");
