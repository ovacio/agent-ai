import { loadCalendarConfig, loadGoogleCredentials, saveGoogleRefreshToken } from "./integrations/calendar-config.ts";
import { authorizeGoogle } from "./integrations/google-oauth.ts";

try {
  if (!loadCalendarConfig()) throw new Error("Сначала создайте calendar.json по образцу calendar.json.example. См. notes/google-calendar-guide.md.");
  const credentials = loadGoogleCredentials(process.cwd());
  const token = await authorizeGoogle(credentials, (url) => {
    console.log("Откройте ссылку в обычном браузере и выберите аккаунт владельца календаря (ожидание — 5 минут):\n" + url);
  });
  saveGoogleRefreshToken(process.cwd(), credentials, token);
  console.log("✓ Google Calendar подключён. Токен сохранён в .secrets с правами 600. Проверка чтения: bun run calendar:check");
} catch (error) {
  console.error(error instanceof Error && !('code' in error) ? error.message : "Не удалось подключить календарь. Проверьте файлы и права по инструкции.");
  process.exitCode = 1;
}
