import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";

// Отдельные очереди вопросов и свежих ответов на подтверждение.
export function createTerminalInput(
  source: NodeJS.ReadStream = process.stdin,
  output: NodeJS.WriteStream = process.stdout,
) {
  const terminal = Boolean(source.isTTY && output.isTTY);
  const stream = new PassThrough();
  const editor = createInterface({ input: stream, output, terminal });
  editor.setPrompt("вы › ");
  const questions: string[] = [];
  let questionWaiter: ((line: string | undefined) => void) | undefined;
  let approvalWaiter: ((approved: boolean) => void) | undefined;
  let closed = false;
  let pending = "";
  let paste = "";
  let pasting = false;
  let pasteDuringApproval = false;
  let plainPaste = "";
  let plainTimer: ReturnType<typeof setTimeout> | undefined;
  const decoder = new StringDecoder("utf8");
  const start = "\x1b[200~";
  const end = "\x1b[201~";

  const enqueue = (line: string) => {
    if (questionWaiter) {
      const resolve = questionWaiter;
      questionWaiter = undefined;
      resolve(line);
    } else questions.push(line);
  };

  editor.on("line", (line) => {
    const text = line.replaceAll("\u2028", "\n");
    if (approvalWaiter) {
      const resolve = approvalWaiter;
      approvalWaiter = undefined;
      resolve(text.trim().toLowerCase() === "да");
    } else enqueue(text);
  });

  // Некоторые терминалы вставляют текст без маркеров bracketed paste.
  // Собираем соседние пакеты вставки до короткой паузы.
  const flushPlainPaste = () => {
    clearTimeout(plainTimer);
    plainTimer = undefined;
    const text = plainPaste;
    plainPaste = "";
    if (!text) return;
    if (!terminal || /^\/(skills|reset|exit|paste|end)(?:\r|\n|$)/.test(text)) {
      stream.write(text);
      return;
    }
    const submit = /[\r\n]$/.test(text);
    const body = submit ? text.replace(/(?:\r\n|\r|\n)$/, "") : text;
    editor.write(body.replace(/\r\n?|\n/g, "\u2028"));
    if (submit) stream.write("\r");
  };

  const writePlain = (text: string) => {
    if (!text) return;
    if (terminal && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text) &&
        (plainPaste || text.length > 1)) {
      plainPaste += text;
      clearTimeout(plainTimer);
      plainTimer = setTimeout(flushPlainPaste, 100);
    } else {
      flushPlainPaste();
      stream.write(text);
    }
  };

  const consume = (chunk: Buffer) => {
    pending += decoder.write(chunk);
    while (pending) {
      const marker = pasting ? end : start;
      const index = pending.indexOf(marker);
      if (index >= 0) {
        const before = pending.slice(0, index);
        pending = pending.slice(index + marker.length);
        if (pasting) {
          paste += before;
          if (approvalWaiter && !pasteDuringApproval) enqueue(paste);
          else editor.write(paste.replace(/\r\n?|\n/g, "\u2028")
            .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ""));
          paste = "";
        } else {
          writePlain(before);
          flushPlainPaste();
          pasteDuringApproval = Boolean(approvalWaiter);
        }
        pasting = !pasting;
        continue;
      }
      // Сохраняем незавершённый маркер, если он разделён между пакетами.
      let keep = Math.min(marker.length - 1, pending.length);
      while (keep > 0 && !marker.startsWith(pending.slice(-keep))) keep--;
      const ready = pending.slice(0, pending.length - keep);
      if (pasting) paste += ready;
      else writePlain(ready);
      pending = keep ? pending.slice(-keep) : "";
      break;
    }
  };

  const close = () => {
    if (closed) return;
    flushPlainPaste();
    closed = true;
    source.off("data", consume);
    source.off("end", close);
    source.pause();
    editor.close();
    if (terminal) {
      source.setRawMode(false);
      output.write("\x1b[?2004l");
    }
    questionWaiter?.(undefined);
    approvalWaiter?.(false);
    questionWaiter = undefined;
    approvalWaiter = undefined;
  };
  editor.on("close", close);
  source.on("data", consume);
  source.on("end", close);
  if (terminal) {
    source.setRawMode(true);
    output.write("\x1b[?2004h");
  }

  const nextLine = async (): Promise<string | undefined> => {
    if (questions.length) return questions.shift();
    if (closed) return undefined;
    return new Promise((resolve) => { questionWaiter = resolve; });
  };

  return {
    async question() {
      editor.setPrompt("вы › ");
      const first = await nextLine();
      if (first?.trim() !== "/paste") return first;
      editor.setPrompt("");
      output.write("Введите строки сообщения, затем /end на отдельной строке.\n");
      const lines: string[] = [];
      while (true) {
        const line = await nextLine();
        if (line === undefined) return undefined;
        if (line.trim() === "/end") return lines.join("\n");
        lines.push(line);
      }
    },
    approve(prompt: string): Promise<boolean> {
      if (!terminal || closed) return Promise.resolve(false);
      flushPlainPaste();
      // Текст, набранный до показа запроса, остаётся очередным вопросом.
      if (editor.line) {
        enqueue(editor.line.replaceAll("\u2028", "\n"));
        editor.write("", { ctrl: true, name: "u" });
      }
      return new Promise((resolve) => {
        approvalWaiter = resolve;
        editor.setPrompt(prompt);
        output.write(prompt);
      });
    },
    close,
  };
}
