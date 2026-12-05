import { clearLine, createInterface, cursorTo, type Interface } from "node:readline";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

const BEGIN = "\x1b[200~", END = "\x1b[201~";
const MAX_INPUT = 65536;

// Единственный владелец stdin: сообщения и подтверждения не имеют общей очереди.
export class CliInput {
  literalMessage = false;
  private readonly stream = new PassThrough();
  private lines: Interface;
  private history: string[] = [];
  private readonly decoder = new StringDecoder("utf8");
  private pending?: { kind: "message" | "confirmation"; resolve: (value?: string) => void };
  private fragments: string[] = [];
  private wire = "";
  private bytes = 0;
  private pasting = false;
  private pasted = false;
  private manual = false;
  private closed = false;
  private pipe = "";
  private pipeRead = false;
  private readonly wasRaw: boolean;

  constructor(private readonly source: Readable, private readonly output: Writable, readonly interactive: boolean) {
    const terminal = source as Readable & { isRaw?: boolean; setRawMode?: (enabled: boolean) => void };
    this.wasRaw = Boolean(terminal.isRaw);
    this.lines = this.createLines();
    if (interactive) {
      terminal.setRawMode?.(true);
      output.write("\x1b[?2004h");
    }
    source.on("data", this.data);
    source.once("end", this.end);
    source.once("error", this.close);
  }

  private data = (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.bytes += Buffer.byteLength(text);
    if (this.bytes > MAX_INPUT) {
      this.output.write("\nСлишком большой ввод (максимум 64 КиБ). Ввод закрыт.\n");
      this.pipe = "";
      this.close();
      return;
    }
    if (!this.interactive) { this.pipe += text; return; }
    this.wire += text;
    // Маркеры могут быть разделены между несколькими data-событиями.
    while (this.wire) {
      const escape = this.wire.indexOf("\x1b");
      if (escape === -1) { this.forward(this.wire); this.wire = ""; break; }
      if (escape > 0) { this.forward(this.wire.slice(0, escape)); this.wire = this.wire.slice(escape); }
      if (this.wire.startsWith(BEGIN)) {
        this.pasting = true;
        if (this.pending) this.pasted = true;
        this.wire = this.wire.slice(BEGIN.length);
      } else if (this.wire.startsWith(END)) {
        this.pasting = false;
        if (this.manual && this.lines.line === "") this.pasted = false;
        this.wire = this.wire.slice(END.length);
      } else if (BEGIN.startsWith(this.wire) || END.startsWith(this.wire)) break;
      else { this.forward(this.wire[0]); this.wire = this.wire.slice(1); }
    }
  };

  private forward(text: string) {
    // Набранное во время работы модели не становится будущим подтверждением.
    if (this.pending && (!this.pasting || this.pasted)) this.stream.write(text);
  }

  private line(line: string) {
    if (!this.pending) return;
    if (this.pasting) { this.fragments.push(line); return; }
    if (this.pending.kind === "confirmation") {
      this.finish(this.pasted ? undefined : line);
    } else if (this.manual) {
      if (line === "/send" && !this.pasted) this.finish(this.fragments.join("\n"));
      else { this.fragments.push(line); this.pasted = false; }
    } else if (!this.pasted && line === "/paste") {
      this.manual = true;
      this.output.write("Многострочный ввод; завершите отдельной строкой /send.\n");
    } else this.finish([...this.fragments, line].join("\n"));
  }

  private finish(value?: string) {
    const pending = this.pending;
    if (pending?.kind === "message") {
      // Отдельную /reset часто копируют из сообщения о лимите. Enter после
      // вставки должен запустить команду; код/цитаты и явный /paste остаются текстом.
      const standaloneReset = value?.trim() === "/reset";
      this.literalMessage = this.manual || (this.pasted && !standaloneReset);
    }
    this.pending = undefined;
    this.fragments = [];
    this.pasted = false;
    this.manual = false;
    this.bytes = 0;
    pending?.resolve(value);
  }

  private read(kind: "message" | "confirmation", prompt: string): Promise<string | undefined> {
    if (this.pending) throw new Error("CLI уже ожидает ввод");
    if (this.closed) return Promise.resolve(undefined);
    if (this.interactive) {
      this.lines.setPrompt("");
      this.clearDraft();
      this.lines.setPrompt(prompt);
      cursorTo(this.output, 0);
      clearLine(this.output, 0);
      this.lines.prompt();
    }
    return new Promise((resolve) => { this.pending = { kind, resolve }; });
  }

  private clearDraft() {
    // В Bun Ctrl+U может не очищать буфер. Новый редактор гарантирует свежий ввод
    // без записи в readonly-поля readline; stdin по-прежнему принадлежит CliInput.
    this.lines.removeListener("close", this.close);
    this.lines.close();
    this.lines = this.createLines();
  }

  private createLines(): Interface {
    const lines = createInterface({ input: this.stream, output: this.interactive ? this.output : undefined,
      terminal: this.interactive, history: this.history });
    lines.on("line", (line) => this.line(line));
    lines.on("history", (history) => { this.history = [...history]; });
    lines.on("close", this.close);
    return lines;
  }

  get isClosed() { return this.closed; }

  get canShowNotification(): boolean {
    return this.pending?.kind === "message" && !this.pasting && !this.pasted && !this.manual;
  }

  showNotification(text: string): void {
    if (!this.canShowNotification) return;
    if (this.interactive) {
      clearLine(this.output, 0);
      cursorTo(this.output, 0);
    }
    this.output.write(text + "\n");
    if (this.interactive) this.lines.prompt(true);
  }

  nextMessage(): Promise<string | undefined> {
    if (!this.interactive && this.closed && !this.pipeRead) {
      this.pipeRead = true;
      return Promise.resolve(this.pipe || undefined);
    }
    return this.read("message", "вы › ");
  }

  async confirm(signal?: AbortSignal): Promise<boolean> {
    if (!this.interactive || signal?.aborted) return false;
    const pending = this.read("confirmation", "Введите «да» для этого действия, любой другой ответ — отказ › ");
    const cancel = () => {
      if (this.pending?.kind !== "confirmation") return;
      this.clearDraft();
      this.output.write("\n");
      this.finish();
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try { return (await pending)?.trim().toLowerCase() === "да"; }
    finally { signal?.removeEventListener("abort", cancel); }
  }

  private end = () => {
    this.data(this.decoder.end());
    if (!this.interactive && this.pending?.kind === "message") {
      this.pipeRead = true;
      this.finish(this.pipe || undefined);
    }
    this.close();
  };

  close = () => {
    if (this.closed) return;
    this.closed = true;
    this.finish();
    this.source.removeListener("data", this.data);
    this.source.removeListener("end", this.end);
    this.source.removeListener("error", this.close);
    this.lines.close();
    this.stream.destroy();
    if (this.interactive) {
      const terminal = this.source as Readable & { setRawMode?: (enabled: boolean) => void };
      terminal.setRawMode?.(this.wasRaw);
      this.output.write("\x1b[?2004l");
    }
    this.source.pause();
  };
}
