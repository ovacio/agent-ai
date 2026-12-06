import { githubNumber, githubRepo, githubRef, githubSha } from "./github.ts";
import { verifyToolExecution } from "../security.ts";

export class GithubHttp {
  #api = "https://api.github.com";
  #auth = "https://github.com";
  #timeout = 10000;
  static localFixture(origin: string, timeout = 1000) {
    const url = new URL(origin);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/" || url.search || url.hash || url.username || url.password || !Number.isInteger(timeout) || timeout < 10 || timeout > 10000) throw new Error("GitHub: нужен локальный имитатор.");
    const http = new GithubHttp(); http.#api = http.#auth = url.origin; http.#timeout = timeout; return http;
  }
  async #json(url: URL, init: RequestInit, secrets: readonly string[], signal?: AbortSignal): Promise<unknown> {
    await verifyToolExecution();
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), this.#timeout);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(url, { ...init, redirect: "error", credentials: "omit", proxy: false,
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal });
      if (!response.ok) {
        await response.body?.cancel();
        const detail = response.status === 401 ? "Срок доступа истёк: выполните github:connect." : response.status === 403 || response.status === 429 ? "Проверьте права приложения, одобрение организации и лимит GitHub; автоматических повторов нет." : response.status === 404 ? "Ресурс не найден или недоступен приложению." : "Повторите позже.";
        throw new Error(`GitHub: HTTP ${response.status}. ${detail}`);
      }
      if (!/^application\/(?:json|vnd\.github\+json)(?:;|$)/i.test(response.headers.get("content-type") ?? "") || !response.body) throw new Error();
      reader = response.body.getReader();
      const chunks: Uint8Array[] = []; let size = 0;
      while (true) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > 1024 * 1024) throw new Error(); chunks.push(value); }
      const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      const data: unknown = JSON.parse(text), decoded = JSON.stringify(data);
      if (secrets.some((secret) => secret && (text.includes(secret) || decoded.includes(secret)))) throw new Error();
      return data;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("GitHub: HTTP")) throw error;
      throw new Error("GitHub: запрос не завершён, истёк таймаут или ответ некорректен. Содержимое ответа скрыто.");
    } finally { controller.abort(); clearTimeout(timer); await reader?.cancel().catch(() => {}); }
  }
  #get(path: string, query: Record<string, string>, token: string, secrets: readonly string[], signal?: AbortSignal) {
    const url = new URL(path, this.#api); url.search = new URLSearchParams(query).toString();
    return this.#json(url, { method: "GET", headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + token,
      "X-GitHub-Api-Version": "2026-03-10", "User-Agent": "personal-agent-readonly" } }, [token, ...secrets], signal);
  }
  user(token: string, secrets: readonly string[] = [], signal?: AbortSignal) { return this.#get("/user", {}, token, secrets, signal); }
  installations(token: string, secrets: readonly string[], signal?: AbortSignal) { return this.#get("/user/installations", { per_page: "100", page: "1" }, token, secrets, signal); }
  repositories(id: number, page: number, perPage: number, token: string, secrets: readonly string[], signal?: AbortSignal) {
    return this.#get(`/user/installations/${githubNumber(id)}/repositories`, { per_page: String(perPage), page: String(githubNumber(page)) }, token, secrets, signal);
  }
  repository(repo: string, token: string, secrets: readonly string[], signal?: AbortSignal) { return this.#get("/repos/" + githubRepo(repo), {}, token, secrets, signal); }
  branches(repo: string, page: number, token: string, secrets: readonly string[], signal?: AbortSignal) {
    return this.#get(`/repos/${githubRepo(repo)}/branches`, { per_page: "20", page: String(githubNumber(page)) }, token, secrets, signal);
  }
  branch(repo: string, name: string, token: string, secrets: readonly string[], signal?: AbortSignal) {
    return this.#get(`/repos/${githubRepo(repo)}/branches/${encodeURIComponent(githubRef(name))}`, {}, token, secrets, signal);
  }
  commits(repo: string, query: { page: number; ref?: string; since?: string; until?: string }, token: string, secrets: readonly string[], signal?: AbortSignal) {
    return this.#get(`/repos/${githubRepo(repo)}/commits`, { per_page: "20", page: String(githubNumber(query.page)),
      ...(query.ref ? { sha: githubRef(query.ref) } : {}), ...(query.since ? { since: query.since } : {}), ...(query.until ? { until: query.until } : {}) }, token, secrets, signal);
  }
  commit(repo: string, sha: string, token: string, secrets: readonly string[], signal?: AbortSignal) {
    // Git database API возвращает метаданные коммита без файлов и patch/diff.
    return this.#get(`/repos/${githubRepo(repo)}/git/commits/${githubSha(sha)}`, {}, token, secrets, signal);
  }
  items(repo: string, kind: "issues" | "pulls", page: number, state: string, token: string, secrets: readonly string[], signal?: AbortSignal) {
    if (!["issues", "pulls"].includes(kind) || !["open", "closed", "all"].includes(state)) throw new Error("GitHub: чтение не разрешено.");
    return this.#get(`/repos/${githubRepo(repo)}/${kind}`, { per_page: "20", page: String(githubNumber(page)), state, sort: "updated", direction: "desc" }, token, secrets, signal);
  }
  item(repo: string, kind: "issues" | "pulls", number: number, token: string, secrets: readonly string[], signal?: AbortSignal) {
    if (!["issues", "pulls"].includes(kind)) throw new Error("GitHub: чтение не разрешено.");
    return this.#get(`/repos/${githubRepo(repo)}/${kind}/${githubNumber(number)}`, {}, token, secrets, signal);
  }
  device(clientId: string, signal?: AbortSignal) { return this.#oauth("/login/device/code", { client_id: clientId }, signal); }
  poll(clientId: string, code: string, signal?: AbortSignal) { return this.#oauth("/login/oauth/access_token", { client_id: clientId, device_code: code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }, signal); }
  refresh(clientId: string, refreshToken: string, signal?: AbortSignal) { return this.#oauth("/login/oauth/access_token", { client_id: clientId, refresh_token: refreshToken, grant_type: "refresh_token" }, signal); }
  #oauth(path: string, form: Record<string, string>, signal?: AbortSignal) {
    return this.#json(new URL(path, this.#auth), { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) }, [], signal);
  }
}
