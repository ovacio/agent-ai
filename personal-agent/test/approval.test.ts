import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { CliInput } from "../src/cli-input.ts";

function terminal(interactive = true) {
  const source = new PassThrough(), output = new PassThrough();
  let shown = "";
  output.on("data", (data) => { shown += data.toString(); });
  return { source, input: new CliInput(source, output, interactive), shown: () => shown };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

// Вставленная отдельная /reset — команда после Enter; блок текста ей не становится.
{
  const t = terminal();
  try {
    const reset = t.input.nextMessage();
    t.source.write("\x1b[200~/reset\n\x1b[201~");
    await tick();
    t.source.write("\r");
    assert.equal((await reset)?.trim(), "/reset");
    assert.equal(t.input.literalMessage, false);
    const example = t.input.nextMessage();
    t.source.write("\x1b[200~Пример:\n/reset\x1b[201~\r");
    assert.equal(await example, "Пример:\n/reset");
    assert.equal(t.input.literalMessage, true);
    const literal = t.input.nextMessage();
    t.source.write("/paste\r/reset\r/send\r");
    assert.equal(await literal, "/reset");
    assert.equal(t.input.literalMessage, true);
  } finally { t.input.close(); }
}

// Одно приглашение при старте и каждом новом ожидании, включая подтверждение.
{
  const t = terminal();
  try {
    for (const text of ["первый вопрос", "", "следующий вопрос"]) {
      const before = t.shown().length;
      const pending = t.input.nextMessage();
      assert.equal(t.shown().slice(before).split("вы › ").length - 1, 1);
      t.source.write(text + "\r");
      assert.equal(await pending, text);
    }
    const before = t.shown().length;
    const approval = t.input.confirm();
    assert.equal(t.shown().slice(before).split("Введите «да»").length - 1, 1);
    assert.ok(!t.shown().slice(before).includes("вы › "));
    t.source.write("нет\r");
    assert.equal(await approval, false);
  } finally { t.input.close(); }
}

// Настоящий readline: разделённые маркеры, UTF-8, пустые строки и завершающий LF.
{
  const t = terminal();
  try {
    let submitted = false;
    const pending = t.input.nextMessage().then((value) => { submitted = true; return value; });
    const prompt = "Используй run_command\nбез изменений:\n\nif command -v printenv; then echo ok; fi\n\nПокажи результат.\n";
    for (const byte of Buffer.from("\x1b[200~" + prompt + "\x1b[201~")) t.source.write(Buffer.from([byte]));
    await tick();
    assert.equal(submitted, false, "Вставка не отправляется до отдельного Enter");
    t.source.write("\r");
    assert.equal(await pending, prompt, "Весь промпт передаётся без потери строк");
    assert.equal(t.input.literalMessage, true);
    assert.equal(t.shown().split("вы › ").length - 1, 1, "Нет двойного приглашения");
    // Старые строки и незавершённый ввод во время работы агента не дают согласия.
    t.source.write("да\rстарый ответ");
    let approved = false;
    const answer = t.input.confirm().then((value) => { approved = true; return value; });
    await tick();
    assert.equal(approved, false);
    t.source.write("нет\r");
    assert.equal(await answer, false);
    const fresh = t.input.confirm();
    t.source.write("да\r");
    assert.equal(await fresh, true);
    // Вставка не может одобрить действие, даже если содержит ровно «да».
    const pasted = t.input.confirm();
    t.source.write("\x1b[200~да\n\x1b[201~\r");
    assert.equal(await pasted, false);
    const eof = t.input.confirm();
    t.source.end();
    assert.equal(await eof, false);
    assert.equal(await t.input.nextMessage(), undefined);
  } finally { t.input.close(); }
}

// Явный режим не зависит от поддержки bracketed paste терминалом.
{
  const t = terminal();
  try {
    const pending = t.input.nextMessage();
    t.source.write("/paste\rстрока 1\r\r/exit\r");
    t.source.write("\x1b[200~/send\nстрока 2\x1b[201~\r");
    t.source.write("/send\r");
    assert.equal(await pending, "строка 1\n\n/exit\n/send\nстрока 2");
    const next = t.input.nextMessage();
    t.source.write("следующий вопрос\r");
    assert.equal(await next, "следующий вопрос");
    assert.equal(t.input.literalMessage, false);
    const trailing = t.input.nextMessage();
    t.source.write("/paste\r\x1b[200~текст\n\x1b[201~/send\r");
    assert.equal(await trailing, "текст");
    const commandText = t.input.nextMessage();
    t.source.write("/paste\r/exit\r/send\r");
    assert.equal(await commandText, "/exit");
    assert.equal(t.input.literalMessage, true, "Команда внутри /paste остаётся текстом");
  } finally { t.input.close(); }
}

// Пайп читается целиком до EOF и никогда не подтверждает опасные действия.
{
  const t = terminal(false);
  try {
    const pending = t.input.nextMessage();
    t.source.write("вопрос\n\nкоманда\nда\n");
    assert.equal(await t.input.confirm(), false);
    t.source.end();
    assert.equal(await pending, "вопрос\n\nкоманда\nда\n");
    assert.equal(await t.input.nextMessage(), undefined);
  } finally { t.input.close(); }
}
// Напоминание сохраняет набранный вопрос и не попадает в подтверждение.
{
  const t = terminal();
  try {
    assert.equal(t.input.canShowNotification, false);
    const question = t.input.nextMessage();
    t.source.write("мой черновик");
    assert.equal(t.input.canShowNotification, true);
    t.input.showNotification("Пора проверить календарь");
    t.source.write("\r");
    assert.equal(await question, "мой черновик");
    assert.ok(t.shown().includes("Пора проверить календарь"));

    const approval = t.input.confirm();
    assert.equal(t.input.canShowNotification, false);
    t.input.showNotification("Скрыто во время подтверждения");
    assert.ok(!t.shown().includes("Скрыто во время подтверждения"));
    t.source.write("да\r");
    assert.equal(await approval, true);

    const pasted = t.input.nextMessage();
    t.source.write("\x1b[200~несколько\nстрок");
    assert.equal(t.input.canShowNotification, false);
    t.source.write("\x1b[201~\r");
    assert.equal(await pasted, "несколько\nстрок");
  } finally { t.input.close(); }
}
console.log("✓ CLI: многострочная вставка, /paste, один prompt, свежее подтверждение и отказ при EOF/пайпе");
