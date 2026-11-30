// Настоящие локальные эмбеддинги через LiteLLM. Финальный ответ имитируется.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { openMemory } from "../src/memory.ts";
import { embedTexts } from "../src/llm.ts";
import { config } from "../src/config.ts";
import { createAgent } from "../src/agent.ts";

const gateway = config.gatewayUrl;
const path = join(mkdtempSync(join(tmpdir(), "local-memory-")), "memory.sqlite");
let memory = openMemory(path);
const state = { history: [{ role: "system", content: "test" }], tokensUsed: 0, activeTurns: [] };
const facts = [
  "Мои увлечения — разведение кактусов.",
  "Пользуюсь исключительно велосипедом: автомобиль не вожу.",
  "Мой любимый напиток — зелёный чай.",
  "Не употребляю мясо и рыбу. Предпочитаю растительную пищу.",
];
for (const [index, text] of facts.entries()) {
  memory.save(state, { id: "turn-" + index, messages: [{ role: "user", content: text }] });
}
memory.close();
memory = openMemory(path);

try {
  const { vectors, tokens } = await embedTexts(["Смысловой поиск по памяти", "Семантическое извлечение записей"]);
  assert.equal(vectors.length, 2);
  assert.equal(vectors[0].length, 384);
  assert.ok(tokens > 0);

  const query = "Какие блюда подойдут вегетарианцу?";
  const terms = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? []);
  const queryTerms = terms(query);
  assert.ok([...terms(facts[3])].every((word) => !queryTerms.has(word)), "В примере нет общих слов");
  const found = await memory.recall(query, []);
  assert.equal(found.warning, undefined);
  assert.ok(found.records[0]?.includes("растительную пищу"), "Первым должен быть факт о питании");
  console.log("✓ Русский вопрос без общих слов нашёл нужный факт через реальные векторы");

  const db = new Database(path, { readonly: true });
  const indexed = db.query<{ model: string; count: number }, []>(
    "SELECT model, count(*) AS count FROM chunks WHERE vector IS NOT NULL GROUP BY model",
  ).all();
  db.close();
  assert.equal(indexed[0].model, config.embeddingModel + ":" + config.embeddingVersion);
  assert.equal(indexed[0].count, facts.length);

  let injected = false;
  const relay = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname.endsWith("/embeddings")) {
      return fetch(gateway.replace(/\/$/, "") + "/v1/embeddings", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + config.gatewayKey },
        body: await request.text(), proxy: false, redirect: "error",
      });
    }
    const body = await request.json();
    injected = body.messages.some((entry: { content: string }) => entry.content?.includes("растительную пищу"));
    return Response.json({ choices: [{ message: { role: "assistant", content: "Подойдут блюда из овощей." } }],
      usage: { total_tokens: 1, prompt_tokens: 1 } });
  } });
  try {
    config.gatewayUrl = String(relay.url);
    const agent = createAgent([], "test", () => {}, async () => {}, memory);
    assert.equal(await agent.ask(query), "Подойдут блюда из овощей.");
    assert.ok(injected, "Факт из локальной памяти должен попасть в запрос модели");
    console.log("✓ После открытия базы найденная запись подставлена в контекст агента");
  } finally {
    config.gatewayUrl = gateway;
    await relay.stop(true);
  }
} finally {
  memory.close();
}
