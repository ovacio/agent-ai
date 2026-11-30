import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { createTerminalInput } from "../src/terminal-input.ts";

function session(terminal = true) {
  const source = Object.assign(new PassThrough(), { isTTY: terminal, setRawMode() {} });
  let displayed = "";
  const output = Object.assign(new Writable({
    write(chunk, encoding, callback) { displayed += chunk.toString(); callback(); },
  }), { isTTY: terminal, columns: 80 });
  const input = createTerminalInput(source as unknown as NodeJS.ReadStream, output as unknown as NodeJS.WriteStream);
  return { source, input, displayed: () => displayed };
}

const first = session();
const question = first.input.question();
first.source.write("\x1b[20");
first.source.write("0~Используй daily-note.\nГлавное — проверить агента.\x1b[201");
first.source.write("~");
first.source.write("\r");
assert.equal(await question, "Используй daily-note.\nГлавное — проверить агента.");
const approval = first.input.approve("Подтверждение › ");
first.source.write("да\r");
assert.equal(await approval, true);
first.input.close();

for (const newline of ["\n", "\r\n"]) {
  const raw = session();
  const received = raw.input.question();
  raw.source.write("Используй навык daily-note." + newline);
  await new Promise((resolve) => setTimeout(resolve, 15));
  raw.source.write("Главное за день — проверить персонального агента.");
  raw.source.write("\r");
  assert.equal(await received,
    "Используй навык daily-note.\nГлавное за день — проверить персонального агента.");
  raw.input.close();
}

const queued = session();
for (const character of "запрос\rда\rследующий запрос\r") queued.source.write(character);
assert.equal(await queued.input.question(), "запрос");
let resolved = false;
const denied = queued.input.approve("Подтверждение › ").then((value) => { resolved = true; return value; });
await Promise.resolve();
assert.equal(resolved, false, "Ранее введённое да не подтверждает новое действие");
queued.source.write("нет\r");
assert.equal(await denied, false);
assert.equal(await queued.input.question(), "да");
assert.equal(await queued.input.question(), "следующий запрос");
queued.source.write("да");
const fresh = queued.input.approve("Подтверждение › ");
queued.source.write("нет\r");
assert.equal(await fresh, false, "Набранный заранее текст не становится подтверждением");
assert.equal(await queued.input.question(), "да");
queued.input.close();

const multiline = session();
multiline.source.write("/paste\rПервая строка\rВторая строка\r/end\r");
assert.equal(await multiline.input.question(), "Первая строка\nВторая строка");
multiline.input.close();

const pipe = session(false);
pipe.source.write("запрос\nда\n");
assert.equal(await pipe.input.question(), "запрос");
assert.equal(await pipe.input.approve("Подтверждение › "), false);
assert.equal(await pipe.input.question(), "да");
pipe.input.close();
console.log("✓ CLI: многострочная вставка, разорванные маркеры и свежие подтверждения");
