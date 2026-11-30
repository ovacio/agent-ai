import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { calendarText } from "./calendar.ts";
import { GOOGLE_CALENDAR_SCOPE, GoogleHttp, type GoogleCredentials } from "./google-http.ts";

// Вход только по явной операторской команде.
export async function authorizeGoogle(credentials: GoogleCredentials, showUrl: (url: string) => void,
  http = new GoogleHttp(), timeoutMs = 300000): Promise<string> {
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  let resolveCode!: (code: string) => void, rejectCode!: (error: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  let accepted = false;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: 1024, fetch(request) {
    const url = new URL(request.url);
    const reply = (text: string, status: number) => new Response(text, { status, headers: {
      "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'", "X-Content-Type-Options": "nosniff",
    } });
    if (accepted || request.method !== "GET" || request.url.length > 8192 || url.origin !== server.url.origin || url.pathname !== "/oauth/callback") return reply("Недопустимый запрос.", 400);
    const received = url.searchParams.get("state") ?? "";
    if (url.searchParams.getAll("state").length !== 1 || Buffer.byteLength(received) !== Buffer.byteLength(state) || !timingSafeEqual(Buffer.from(received), Buffer.from(state))) return reply("Неверное состояние авторизации.", 400);
    if (url.searchParams.has("error")) { accepted = true; rejectCode(new Error("Доступ к Google Calendar не предоставлен.")); return reply("Доступ не предоставлен. Вернитесь в терминал.", 200); }
    const code = url.searchParams.get("code");
    if (!code || code.length > 4096 || url.searchParams.getAll("code").length !== 1) return reply("Не получен код авторизации.", 400);
    accepted = true;
    resolveCode(code);
    return reply("Авторизация получена. Закройте эту вкладку и вернитесь в терминал для проверки результата.", 200);
  } });
  const timer = setTimeout(() => rejectCode(new Error("Время входа в Google истекло. Повторите calendar:connect.")), timeoutMs);
  try {
    const redirectUri = new URL("/oauth/callback", server.url).href;
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({ client_id: credentials.clientId, redirect_uri: redirectUri, response_type: "code",
      scope: GOOGLE_CALENDAR_SCOPE, state, code_challenge: challenge, code_challenge_method: "S256", access_type: "offline", prompt: "consent" }).toString();
    showUrl(url.href);
    const code = await codePromise;
    clearTimeout(timer);
    const data = await http.exchange(credentials, code, verifier, redirectUri);
    if (data.token_type !== "Bearer" || typeof data.scope !== "string" || !data.scope.split(" ").includes(GOOGLE_CALENDAR_SCOPE)) {
      throw new Error("Google не предоставил запрошенное разрешение календаря.");
    }
    return calendarText(data.refresh_token, 8192);
  } finally {
    clearTimeout(timer);
    // Дать браузеру получить ответ, но не ждать зависшего соединения бесконечно.
    const shutdown = setTimeout(() => { void server.stop(true); }, 1000);
    try { await server.stop(false); } finally { clearTimeout(shutdown); }
  }
}
