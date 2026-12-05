import { lstatSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { privateDirectory, readLocalJson } from "./calendar-config.ts";
import { record } from "./calendar.ts";
import { githubClientId } from "./github.ts";
import { GithubHttp } from "./github-http.ts";

export type GithubSession = Readonly<{ clientId: string; accessToken: string; expiresAt: number | null; refreshToken?: string; refreshExpiresAt?: number }>;
const token = (v: unknown, prefix: string): v is string => typeof v === "string" && v.startsWith(prefix) && /^[A-Za-z0-9_]{20,512}$/.test(v);
export function parseGithubSession(data: unknown, clientId: string): GithubSession {
  if (!record(data) || data.clientId !== clientId || !token(data.accessToken, "ghu_") ||
      (data.expiresAt !== null && (!Number.isSafeInteger(data.expiresAt) || (data.expiresAt as number) < 1)) ||
      (data.refreshToken !== undefined && (!token(data.refreshToken, "ghr_") || !Number.isSafeInteger(data.refreshExpiresAt) || (data.refreshExpiresAt as number) < 1)) ||
      !Object.keys(data).every((key) => ["clientId", "accessToken", "expiresAt", "refreshToken", "refreshExpiresAt"].includes(key))) throw new Error("GitHub: повреждены данные доступа или они принадлежат другому приложению. Выполните github:connect.");
  return Object.freeze({ clientId, accessToken: data.accessToken, expiresAt: data.expiresAt as number | null,
    ...(typeof data.refreshToken === "string" ? { refreshToken: data.refreshToken, refreshExpiresAt: data.refreshExpiresAt as number } : {}) });
}
function fromResponse(data: unknown, clientId: string, now: number): GithubSession {
  if (!record(data) || typeof data.token_type !== "string" || data.token_type.toLowerCase() !== "bearer" ||
      (data.scope !== undefined && data.scope !== "" && data.scope !== "offline_access")) throw new Error("GitHub: сервер не подтвердил вход GitHub App с ограниченными правами.");
  const expires = (value: unknown) => { if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 366 * 86400) throw new Error("GitHub: неверный срок токена."); return now + (value as number) * 1000; };
  return parseGithubSession({ clientId, accessToken: data.access_token, expiresAt: data.expires_in === undefined ? null : expires(data.expires_in),
    ...(data.refresh_token ? { refreshToken: data.refresh_token, refreshExpiresAt: expires(data.refresh_token_expires_in) } : {}) }, clientId);
}
export class GithubSessionFile {
  constructor(private root: string, private clientId: string) { githubClientId(clientId); }
  read(): GithubSession | undefined {
    const directory = join(this.root, ".secrets");
    if (!lstatSync(directory, { throwIfNoEntry: false })) return undefined;
    privateDirectory(this.root);
    const path = join(directory, "github-session.json");
    if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
    return parseGithubSession(readLocalJson(path, true), this.clientId);
  }
  save(input: GithubSession) {
    const session = parseGithubSession(input, this.clientId), directory = privateDirectory(this.root);
    this.read();
    const temporary = join(directory, "github-session-" + crypto.randomUUID() + ".json");
    writeFileSync(temporary, JSON.stringify(session) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temporary, join(directory, "github-session.json"));
  }
}
export class GithubAuth {
  #session: GithubSession;
  #pending?: Promise<GithubSession>;
  constructor(session: GithubSession, private http = new GithubHttp(), private save: (session: GithubSession) => void = () => {}, private now = Date.now) {
    this.#session = parseGithubSession(session, githubClientId(session.clientId));
  }
  async session(signal?: AbortSignal): Promise<GithubSession> {
    if (this.#session.expiresAt === null || this.#session.expiresAt > this.now() + 60000) return this.#session;
    if (!this.#pending) this.#pending = this.#refresh(signal).finally(() => { this.#pending = undefined; });
    return this.#pending;
  }
  async #refresh(signal?: AbortSignal) {
    const before = this.#session;
    if (!before.refreshToken || !before.refreshExpiresAt || before.refreshExpiresAt <= this.now()) throw new Error("GitHub: доступ истёк. Выполните bun run github:connect.");
    const next = fromResponse(await this.http.refresh(before.clientId, before.refreshToken, signal), before.clientId, this.now());
    if (next.accessToken === before.accessToken) throw new Error("GitHub: обновление доступа не подтверждено.");
    this.save(next); this.#session = next; return next;
  }
}

export async function authorizeGithub(clientId: string, display: (url: string, code: string) => void, options: {
  http?: GithubHttp; signal?: AbortSignal; now?: () => number; pause?: (ms: number) => Promise<void>;
} = {}): Promise<GithubSession> {
  githubClientId(clientId);
  const http = options.http ?? new GithubHttp(), now = options.now ?? Date.now;
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(900000)]) : AbortSignal.timeout(900000);
  const pause = options.pause ?? ((ms: number) => new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new Error("GitHub: вход отменён.")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) abort();
  }));
  const data = await http.device(clientId, signal);
  if (!record(data) || typeof data.device_code !== "string" || !/^[A-Za-z0-9_-]{16,256}$/.test(data.device_code) ||
      typeof data.user_code !== "string" || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(data.user_code) || data.verification_uri !== "https://github.com/login/device" ||
      !Number.isInteger(data.expires_in) || (data.expires_in as number) < 1 || (data.expires_in as number) > 900 ||
      !Number.isInteger(data.interval) || (data.interval as number) < 1 || (data.interval as number) > 30) throw new Error("GitHub: некорректный ответ авторизации.");
  const deadline = now() + (data.expires_in as number) * 1000;
  let interval = data.interval as number;
  display("https://github.com/login/device", data.user_code);
  while (now() < deadline) {
    await pause(interval * 1000); signal.throwIfAborted();
    if (now() >= deadline) break;
    const result = await http.poll(clientId, data.device_code, signal);
    if (record(result) && result.error === "authorization_pending") continue;
    if (record(result) && result.error === "slow_down") { interval = Math.min(30, interval + 5); continue; }
    if (record(result) && result.error) throw new Error("GitHub: вход отклонён или код истёк. Повторите github:connect.");
    return fromResponse(result, clientId, now());
  }
  throw new Error("GitHub: время входа истекло. Повторите github:connect.");
}
