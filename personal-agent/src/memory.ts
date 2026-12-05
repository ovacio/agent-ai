// Постоянная история и гибридный поиск. Сеть доступна только через llm.ts.
import { Database } from "bun:sqlite";
import { mkdirSync, openSync, closeSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config.ts";
import { embedTexts, type Message } from "./llm.ts";

export interface DialogueState {
  history: Message[];
  tokensUsed: number;
  activeTurns: string[];
}

export interface ArchivedTurn {
  id: string;
  messages: Message[];
}

export interface Memory {
  readonly state: DialogueState | undefined;
  getTurn(id: string): ArchivedTurn | undefined;
  save(next: DialogueState, turn?: ArchivedTurn): void;
  recall(question: string, activeTurns: string[]): Promise<{
    records: string[];
    tokens: number;
    warning?: string;
  }>;
  close(): void;
}

interface Chunk {
  id: number;
  text: string;
  model: string | null;
  vector: string | null;
}

const chunkSize = 1200;
const chunkOverlap = 150;
const indexBatchSize = 8;
const recallLimit = 3;
const minimumSimilarity = 0.45;

function normalize(vector: number[]): number[] {
  const norm = Math.hypot(...vector);
  if (!Number.isFinite(norm) || norm === 0) throw new Error("Получен нулевой или некорректный вектор памяти.");
  return vector.map((value) => value / norm);
}

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? []);
}

function chunks(messages: Message[]): string[] {
  const result: string[] = [];
  for (const message of messages) {
    if (!["user", "assistant"].includes(message.role) || !message.content?.trim()) continue;
    const characters = Array.from(message.content);
    const label = message.role === "user" ? "Пользователь\n" : "Ассистент\n";
    for (let offset = 0; offset < characters.length; offset += chunkSize - chunkOverlap) {
      result.push(label + characters.slice(offset, offset + chunkSize).join(""));
      if (offset + chunkSize >= characters.length) break;
    }
  }
  return result;
}

function readState(value: string): DialogueState {
  const state = JSON.parse(value);
  if (!Array.isArray(state?.history) || state.history[0]?.role !== "system" ||
      !state.history.every((message: Message) =>
        ["system", "user", "assistant", "tool"].includes(message?.role) &&
        (typeof message.content === "string" || message.content === null) &&
        (message.tool_calls === undefined || (Array.isArray(message.tool_calls) &&
          message.tool_calls.every((call) => call?.type === "function" &&
            typeof call.id === "string" && typeof call.function?.name === "string" &&
            typeof call.function.arguments === "string"))) &&
        (message.role !== "tool" || typeof message.tool_call_id === "string")) ||
      !Number.isSafeInteger(state.tokensUsed) || state.tokensUsed < 0 ||
      !Array.isArray(state.activeTurns) || !state.activeTurns.every((id: unknown) => typeof id === "string") ||
      state.activeTurns.length !== state.history.filter((message: Message) => message.role === "user").length) {
    throw new Error("Некорректный формат сохранённого диалога.");
  }
  return state;
}

export function openMemory(path: string): Memory {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, "a", 0o600));
  const db = new Database(path);
  let state: DialogueState | undefined;
  let revision = 0;
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
    if (version > 1) throw new Error("База памяти создана более новой версией агента.");
    db.exec(`
      BEGIN;
      CREATE TABLE IF NOT EXISTS dialogue (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL,
        state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        messages TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY,
        turn_id TEXT NOT NULL REFERENCES turns(id),
        text TEXT NOT NULL,
        model TEXT,
        vector TEXT
      );
      CREATE INDEX IF NOT EXISTS chunks_turn ON chunks(turn_id);
      PRAGMA user_version = 1;
      COMMIT;
    `);
    const saved = db.query<{ revision: number; state: string }, []>(
      "SELECT revision, state FROM dialogue WHERE id = 1",
    ).get();
    revision = saved?.revision ?? 0;
    state = saved ? readState(saved.state) : undefined;
  } catch (error) {
    db.close();
    throw error;
  }

  const write = db.transaction((next: DialogueState, turn?: ArchivedTurn) => {
    const { changes } = db.run(
      `INSERT INTO dialogue (id, revision, state) VALUES (1, 1, ?)
       ON CONFLICT(id) DO UPDATE SET revision = revision + 1, state = excluded.state
       WHERE dialogue.revision = ?`,
      [JSON.stringify(next), revision],
    );
    if (!changes) throw new Error("Диалог изменён другим процессом. Перезапустите агент.");
    if (turn) {
      const inserted = db.run("INSERT OR IGNORE INTO turns (id, messages, created_at) VALUES (?, ?, ?)",
        [turn.id, JSON.stringify(turn.messages), new Date().toISOString()]);
      if (inserted.changes) {
        for (const text of chunks(turn.messages)) {
          db.run("INSERT INTO chunks (turn_id, text) VALUES (?, ?)", [turn.id, text]);
        }
      }
    }
  });

  const cache = db.transaction((pending: Chunk[], vectors: number[][], model: string) => {
    for (const [index, chunk] of pending.entries()) {
      db.run("UPDATE chunks SET model = ?, vector = ? WHERE id = ?",
        [model, JSON.stringify(vectors[index]), chunk.id]);
    }
  });

  return {
    get state() { return state && structuredClone(state); },
    getTurn(id) {
      const row = db.query<{ messages: string }, [string]>("SELECT messages FROM turns WHERE id=?").get(id);
      return row ? { id, messages: JSON.parse(row.messages) } : undefined;
    },
    save(next, turn) {
      write(next, turn);
      revision++;
      state = structuredClone(next);
    },
    async recall(question, activeTurns) {
      const candidates = db.query<Chunk, [string]>(
        `SELECT id, text, model, vector FROM chunks
         WHERE turn_id NOT IN (SELECT value FROM json_each(?)) ORDER BY id`,
      ).all(JSON.stringify(activeTurns));
      if (!candidates.length || !question.trim()) return { records: [], tokens: 0 };

      const queryWords = words(question);
      const lexical = candidates.map((chunk) => {
        const terms = words(chunk.text);
        const matches = [...queryWords].filter((term) => terms.has(term)).length;
        return { chunk, score: matches / Math.max(queryWords.size, 1) };
      }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score);
      const model = config.embeddingModel;
      const indexVersion = model + ":" + config.embeddingVersion;
      // Сначала индексируем совпадения по словам, затем старые записи из очереди.
      const ordered = new Map([...lexical.map(({ chunk }) => [chunk.id, chunk] as const),
        ...candidates.map((chunk) => [chunk.id, chunk] as const)]);
      const pending = [...ordered.values()]
        .filter((chunk) => chunk.model !== indexVersion || !chunk.vector).slice(0, indexBatchSize);
      let semantic: { chunk: Chunk; score: number }[] = [];
      let tokens = 0;
      let warning: string | undefined;
      try {
        const embedded = await embedTexts([
          Array.from(question.trim()).slice(0, chunkSize).join(""),
          ...pending.map(({ text }) => text),
        ], model);
        tokens = embedded.tokens;
        const [query, ...vectors] = embedded.vectors.map(normalize);
        cache(pending, vectors, indexVersion);
        for (const [index, chunk] of pending.entries()) {
          chunk.model = indexVersion;
          chunk.vector = JSON.stringify(vectors[index]);
        }
        semantic = candidates.filter((chunk) => chunk.model === indexVersion && chunk.vector).map((chunk) => {
          const vector = JSON.parse(chunk.vector!) as number[];
          if (vector.length !== query.length) {
            // Алиас шлюза может сменить модель. Повторно индексируем такие записи.
            db.run("UPDATE chunks SET model = NULL, vector = NULL WHERE id = ?", [chunk.id]);
            return { chunk, score: 0 };
          }
          return { chunk, score: vector.reduce((sum, value, index) => sum + value * query[index], 0) };
        }).filter(({ score }) => score >= minimumSimilarity).sort((a, b) => b.score - a.score);
      } catch (error) {
        warning = "Векторный поиск недоступен, использован поиск по словам. " + (error as Error).message;
      }

      // Reciprocal rank fusion объединяет ранги независимо от шкалы каждого поиска.
      const ranked = new Map<number, { text: string; score: number }>();
      for (const results of [lexical, semantic]) {
        for (const [index, { chunk }] of results.entries()) {
          const score = (ranked.get(chunk.id)?.score ?? 0) + 1 / (60 + index + 1);
          ranked.set(chunk.id, { text: chunk.text, score });
        }
      }
      return {
        records: [...ranked.values()].sort((a, b) => b.score - a.score)
          .slice(0, recallLimit).map(({ text }) => text),
        tokens,
        warning,
      };
    },
    close: () => db.close(),
  };
}
