import { loadGithub } from "./integrations/github-config.ts";

try {
  const gateway = loadGithub();
  if (!gateway) throw new Error("GitHub не подключён: настройте github.json и выполните bun run github:connect. См. notes/github-guide.md.");
  const [operation = "list_installations", ...rest] = process.argv.slice(2);
  const args = rest.length ? JSON.parse(rest.join(" ")) : {};
  console.log(JSON.stringify(await gateway.githubRead(operation as never, args), null, 2));
  console.log("Модель не вызывалась. Изменения на GitHub не выполнялись.");
} catch (error) { console.error((error as Error).message); process.exitCode = 1; }
