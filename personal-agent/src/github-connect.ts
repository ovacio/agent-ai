import { loadGithubConfig } from "./integrations/github-config.ts";
import { authorizeGithub, GithubAuth, GithubSessionFile } from "./integrations/github-auth.ts";
import { Github } from "./integrations/github-connector.ts";

const controller = new AbortController();
const cancel = () => controller.abort();
process.once("SIGINT", cancel);
try {
  const config = loadGithubConfig();
  if (!config) throw new Error("GitHub: настройте github.json по notes/github-guide.md; нужен Client ID вашего GitHub App.");
  const session = await authorizeGithub(config.clientId, (url, code) => {
    console.log("Откройте в обычном браузере: " + url + "\nОдноразовый код: " + code);
    console.log("Проверьте имя своего GitHub App и его права: Metadata, Issues, Pull requests — Read-only; для веток и коммитов также Contents Read-only. Ожидание до 15 минут; Ctrl+C отменяет вход.");
  }, { signal: controller.signal });
  const result = await new Github(new GithubAuth(session)).checkConnection();
  new GithubSessionFile(process.cwd(), config.clientId).save(session);
  console.log("✓ GitHub: вход выполнен как " + result.login + ". Токены сохранены в .secrets с правами 600.");
  console.log("Доступных установок: " + result.installations.length + (result.installations.length ? ". Выполните bun run github:check." : ". Установите приложение в нужные аккаунты/организации, затем выполните github:check."));
  console.log("Перезапустите общий процесс: bun run agent:stop; затем bun run agent:serve или bun start.");
} catch (error) { console.error(error instanceof Error && error.message.startsWith("GitHub:") ? error.message : "GitHub: вход не завершён. Проверьте настройки по notes/github-guide.md; токены не выводятся."); process.exitCode = 1; }
finally { process.removeListener("SIGINT", cancel); }
