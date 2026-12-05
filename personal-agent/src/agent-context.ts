import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { tools } from "./tools/index.ts";
import { shellName } from "./tools/shell.ts";
import { config } from "./config.ts";
import { findSkills } from "./tools/skills.ts";
import { connectAllMcp, stopAllMcp } from "./tools/mcp.ts";
import { sandbox } from "./sandbox/index.ts";

export async function prepareAgentContext(log = (text: string) => {}) {
  if (process.env.GIGACHAT_CREDENTIALS || process.env.LITELLM_MASTER_KEY || process.env.POSTGRES_PASSWORD) {
    throw new Error("Перенесите административные секреты и ключ провайдера в gateway.env.");
  }
  await sandbox.assertReady();
  const agentsPath = join(process.cwd(), "AGENTS.md");
  const agentsText = existsSync(agentsPath) ? readFileSync(agentsPath, "utf8") : "";
  const skills = await findSkills();
  const skillsText = skills.map((skill) => "- " + skill.name + ": " + skill.description).join("\n");
  const mcpTools = await connectAllMcp(log);

// Инструкция для модели — кто она и как себя вести
  const systemPrompt = `Ты — персональный ассистент-агент.
Ты работаешь в папке ${config.workspace}, терминал: ${shellName}.
Команды и файлы доступны только в одноразовой песочнице без сети в отдельной ВМ.
Вызовы внешних API, запуск программ на хосте и обход шлюза запрещены.
Shell-команды и изменения файлов требуют отдельного подтверждения владельца в CLI или Telegram.
Используй инструменты, чтобы читать и менять файлы и выполнять команды.
Прежде чем менять файл, прочитай его. Отвечай кратко, на языке пользователя.
${agentsText ? "Инструкции проекта из AGENTS.md:\n" + agentsText : ""}
Доступные навыки. Если задача подходит под навык, сначала вызови load_skill с его именем и делай по инструкции:
${skillsText}`;

  return { tools: [...tools, ...mcpTools], systemPrompt, close: stopAllMcp };
}
