import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createLimaTransport, type Exchange, type Result, type SpawnLima } from "../src/sandbox/index.ts";
import { SandboxFatalError } from "../src/security.ts";

class Process extends EventEmitter {
  stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough();
  pid = undefined;
  killed = false;
  ended = false;
  close(code = 0) {
    if (this.ended) return;
    this.ended = true;
    this.emit("close", code);
  }
  kill() { this.killed = true; this.close(137); return true; }
}
function transport(program: Process, start: () => void) {
  const factory: SpawnLima = (args, options) => {
    assert.equal(options.shell, false);
    assert.deepEqual(Object.keys(options.env!).sort(), ["HOME", "LANG", "PATH"]);
    assert.equal(args[0], "--tty=false");
    setTimeout(start, 0);
    return program as unknown as ChildProcessWithoutNullStreams;
  };
  return createLimaTransport(factory);
}
async function bounded(promise: Promise<Result>): Promise<Result> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Транспорт завис после завершения процесса/таймаута")), 1500);
    })]);
  } finally { clearTimeout(timer!); }
}

for (const mode of ["closed", "timeout", "overflow"] as const) {
  const program = new Process();
  let started = false;
  let cancellation: AbortSignal | undefined;
  const run = transport(program, () => {
    program.stdout.write('{"id":1,"broker":{"operation":"test"}}\n');
    if (mode === "closed") setTimeout(() => program.close(), 10);
    if (mode === "overflow") setTimeout(() => program.stderr.write(Buffer.alloc(65537)), 10);
  });
  const never: Exchange = async (_request, signal) => { started = true; cancellation = signal; return new Promise(() => {}); };
  await assert.rejects(bounded(run(["test"], "{}", 100, 65536, never)), SandboxFatalError);
  assert.equal(started, true);
  assert.equal(cancellation?.aborted, true, "Разрешение брокера отзывается при закрытии/таймауте");
}

// Нормальный обмен не должен сломаться из-за отмены при последующем close.
{
  const program = new Process();
  const run = transport(program, () => program.stdout.write('{"id":1,"broker":{"operation":"test"}}\n'));
  let replies = 0;
  program.stdin.on("data", (chunk) => {
    const value = JSON.parse(String(chunk));
    if (value.id === 1) {
      assert.deepEqual(value, { id: 1, result: { ok: true } });
      replies++;
      program.stdout.write('{"result":"ok"}\n');
    }
  });
  program.stdin.on("finish", () => program.close());
  const result = await bounded(run(["test"], "{}", 1000, 65536, async () => ({ ok: true })));
  assert.equal(result.code, 0);
  assert.equal(result.stdout, '{"result":"ok"}');
  assert.equal(replies, 1);
}

// stdout и close могут прийти в одном обороте event loop: полученный финальный
// результат нужно разобрать, но новый запрос брокеру после close запускать нельзя.
{
  const program = new Process();
  const run = transport(program, () => {
    program.stdout.write('{"result":"received-before-close"}\n');
    program.close();
  });
  const result = await bounded(run(["test"], "{}", 1000, 65536, async () => ({})));
  assert.equal(result.stdout, '{"result":"received-before-close"}');
}
{
  const program = new Process();
  let calls = 0;
  const run = transport(program, () => {
    program.stdout.write('{"id":1,"broker":{}}\n');
    program.close();
  });
  await assert.rejects(bounded(run(["test"], "{}", 1000, 65536, async () => { calls++; return {}; })), SandboxFatalError);
  assert.equal(calls, 0, "После закрытия канала внешние операции не начинаются");
}

// Запоздалый результат отменённого вызова не записывается в закрытый канал.
{
  const program = new Process();
  let complete: ((value: object) => void) | undefined;
  const run = transport(program, () => program.stdout.write('{"id":1,"broker":{}}\n'));
  let replies = 0;
  program.stdin.on("data", (chunk) => { if (JSON.parse(String(chunk)).id) replies++; });
  await assert.rejects(bounded(run(["test"], "{}", 50, 65536, async () => new Promise((resolve) => { complete = resolve; }))), SandboxFatalError);
  assert.ok(complete);
  complete!({ sensitive: "late result" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(replies, 0);
}
console.log("✓ Зависший брокер не удерживает транспорт после закрытия процесса или таймаута");
