// Доверенный шлюз внешних интеграций. Не является HTTP-прокси или LLM-шлюзом.
// Пока реализован только локальный имитатор календаря; реальные аккаунты отключены.
export const BROKER_OPERATION = "calendar.list_events" as const;
export type BrokerOperation = typeof BROKER_OPERATION;
export type BrokerGrant = Readonly<{ operation: BrokerOperation; exchange: (request: unknown, signal?: AbortSignal) => Promise<object> }>;

const object = (value: any): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value: unknown, keys: string[]): value is Record<string, any> =>
  object(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const denied = () => new Error("Брокер: операция или аргументы не разрешены");

function dateArgument(args: unknown): string {
  if (!exact(args, ["date"]) || typeof args.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(args.date) ||
      !Number.isFinite(Date.parse(args.date)) || new Date(args.date).toISOString().slice(0, 10) !== args.date) throw denied();
  return args.date;
}

export class IntegrationGateway {
  #origin: string;
  #token: string;
  constructor(calendar: { origin: string; token: string }) {
    const url = new URL(calendar.origin);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/" ||
        url.username || url.password || url.search || url.hash ||
        !/^[A-Za-z0-9_-]{16,256}$/.test(calendar.token)) throw new Error("Брокер: нужен локальный имитатор и отдельный токен коннектора");
    this.#origin = url.origin;
    this.#token = calendar.token;
  }

  // Создаётся ядром после проверки локальной политики и подтверждения (если нужно).
  // Замыкание привязано к одной операции, точным аргументам и одному исполнению.
  grant(operation: BrokerOperation, args: unknown): BrokerGrant {
    if (operation !== BROKER_OPERATION) throw denied();
    const date = dateArgument(args);
    let used = false;
    return Object.freeze({ operation, exchange: async (request: unknown, signal?: AbortSignal) => {
      if (signal?.aborted || !exact(request, ["operation", "arguments"]) || request.operation !== operation ||
          dateArgument(request.arguments) !== date || used) throw denied();
      used = true;
      return this.listEvents(date, signal);
    } });
  }

  private async listEvents(date: string, signal?: AbortSignal): Promise<object> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      // Ни URL, ни метод, ни заголовки не принимаются от модели или MCP.
      const response = await fetch(this.#origin + "/calendar/events?date=" + date, {
        method: "GET", headers: { Authorization: "Bearer " + this.#token, Accept: "application/json" },
        redirect: "error", proxy: false, signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      });
      if (!response.ok || !response.headers.get("content-type")?.startsWith("application/json") || !response.body) throw denied();
      reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 32768) throw denied();
        chunks.push(value);
      }
      const text = Buffer.concat(chunks).toString("utf8");
      // Даже отражённый API токен не попадает в канал MCP или сообщение об ошибке.
      if (text.includes(this.#token)) throw denied();
      const data = JSON.parse(text);
      if (!object(data) || !Array.isArray(data.events) || data.events.length > 50) throw denied();
      const events = data.events.map((event: unknown) => {
        if (!object(event) || !["id", "title", "start", "end"].every((key) =>
          typeof event[key] === "string" && event[key].length <= 512)) throw denied();
        return { id: event.id, title: event.title, start: event.start, end: event.end };
      });
      const result = { events };
      if (JSON.stringify(result).includes(this.#token)) throw denied();
      return result;
    } catch { throw new Error("Брокер: чтение календаря не выполнено"); }
    finally { controller.abort(); await reader?.cancel().catch(() => {}); clearTimeout(timer); }
  }
}
