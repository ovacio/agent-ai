// Окно терминала, через которое вы общаетесь с агентом.

import { createInterface } from "node:readline";
import { createAgent } from "./agent.ts";
import { tools } from "./tools/index.ts";
import { shellName } from "./tools/shell.ts";
import { config } from "./config.ts";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { findSkills } from "./tools/skills.ts";
import { connectAllMcp, stopAllMcp } from "./tools/mcp.ts";

// Shell и MCP наследуют окружение CLI. Секреты шлюза принадлежат другому процессу.
if (process.env.GIGACHAT_CREDENTIALS || process.env.LITELLM_MASTER_KEY) {
  console.error("Перенесите GIGACHAT_CREDENTIALS и LITELLM_MASTER_KEY из окружения агента в gateway.env.");
  process.exit(1);
}

// Цвета в терминале
const gray = (text: string) => "\x1b[90m" + text + "\x1b[0m";
const cyan = (text: string) => "\x1b[96m" + text + "\x1b[0m";
const red = (text: string) => "\x1b[91m" + text + "\x1b[0m";
const orange = (text: string) => "\x1b[38;5;208m" + text + "\x1b[0m";

const agentsPath = join(process.cwd(), "AGENTS.md");
const agentsText = existsSync(agentsPath)
  ? readFileSync(agentsPath, "utf8")
  : "";
const skills = await findSkills();
const skillsText = skills
  .map((s) => "- " + s.name + ": " + s.description)
  .join("\n");
const mcpMessages: string[] = [];
const mcpTools = await connectAllMcp((text) => mcpMessages.push(text));

// Инструкция для модели — кто она и как себя вести
const systemPrompt = `Ты — персональный ассистент-агент.
Ты работаешь в папке ${config.workspace}, терминал: ${shellName}.
Используй инструменты, чтобы читать и менять файлы и выполнять команды.
Прежде чем менять файл, прочитай его. Отвечай кратко, на языке пользователя.
${agentsText ? "Инструкции проекта из AGENTS.md:\n" + agentsText : ""}
Доступные навыки. Если задача подходит под навык, сначала вызови load_skill с его именем и делай по инструкции:
${skillsText}`;

const agent = createAgent([...tools, ...mcpTools], systemPrompt, (text) =>
  console.log(gray("  " + text)),
);

const banner = [
  ` ██▓███  ▓█████  ██▀███    ██████  ▒█████   ███▄    █  ▄▄▄       ██▓        ▄▄▄        ▄████ ▓█████  ███▄    █ ▄▄▄█████▓
▓██░  ██▒▓█   ▀ ▓██ ▒ ██▒▒██    ▒ ▒██▒  ██▒ ██ ▀█   █ ▒████▄    ▓██▒       ▒████▄     ██▒ ▀█▒▓█   ▀  ██ ▀█   █ ▓  ██▒ ▓▒
▓██░ ██▓▒▒███   ▓██ ░▄█ ▒░ ▓██▄   ▒██░  ██▒▓██  ▀█ ██▒▒██  ▀█▄  ▒██░       ▒██  ▀█▄  ▒██░▄▄▄░▒███   ▓██  ▀█ ██▒▒ ▓██░ ▒░
▒██▄█▓▒ ▒▒▓█  ▄ ▒██▀▀█▄    ▒   ██▒▒██   ██░▓██▒  ▐▌██▒░██▄▄▄▄██ ▒██░       ░██▄▄▄▄██ ░▓█  ██▓▒▓█  ▄ ▓██▒  ▐▌██▒░ ▓██▓ ░ 
▒██▒ ░  ░░▒████▒░██▓ ▒██▒▒██████▒▒░ ████▓▒░▒██░   ▓██░ ▓█   ▓██▒░██████▒    ▓█   ▓██▒░▒▓███▀▒░▒████▒▒██░   ▓██░  ▒██▒ ░ 
▒▓▒░ ░  ░░░ ▒░ ░░ ▒▓ ░▒▓░▒ ▒▓▒ ▒ ░░ ▒░▒░▒░ ░ ▒░   ▒ ▒  ▒▒   ▓▒█░░ ▒░▓  ░    ▒▒   ▓▒█░ ░▒   ▒ ░░ ▒░ ░░ ▒░   ▒ ▒   ▒ ░░   
░▒ ░      ░ ░  ░  ░▒ ░ ▒░░ ░▒  ░ ░  ░ ▒ ▒░ ░ ░░   ░ ▒░  ▒   ▒▒ ░░ ░ ▒  ░     ▒   ▒▒ ░  ░   ░  ░ ░  ░░ ░░   ░ ▒░    ░    
░░          ░     ░░   ░ ░  ░  ░  ░ ░ ░ ▒     ░   ░ ░   ░   ▒     ░ ░        ░   ▒   ░ ░   ░    ░      ░   ░ ░   ░      
            ░  ░   ░           ░      ░ ░           ░       ░  ░    ░  ░         ░  ░      ░    ░  ░         ░          
                                                                                                                        `,
  "модель: " + config.model,
  "папка: " + config.workspace,
  "/skills — навыки · /reset — заново · /exit — выйти",
];

process.stdout.write("\x1b[2J\x1b[3J\x1b[H");

// Размер окна терминала (если узнать не удалось — берём 80 на 24)
const width = process.stdout.columns || 80;
const height = process.stdout.rows || 24;

// Ширина самой длинной строки заставки
const bannerWidth = Math.max(...banner.map((line) => line.length));

// Отступы: сверху и слева, чтобы заставка оказалась посередине
const topPadding = Math.max(0, Math.floor((height - banner.length) / 2) - 2);
const leftPadding = Math.max(0, Math.floor((width - bannerWidth) / 2));

console.log("\n".repeat(topPadding));
for (const [i, line] of banner.entries()) {
  const color = i < 3 ? cyan : gray; // рамка голубая, остальное серое
  console.log(" ".repeat(leftPadding) + color(line));
}

for (const message of mcpMessages) {
  console.log("  " + gray(message));
}

console.log("");

// Читаем то, что вы печатаете, строчка за строчкой
const input = createInterface({ input: process.stdin });
process.stdout.write("вы › ");

for await (const line of input) {
  const text = line.trim();

  if (text === "/skills") {
    const skills = await findSkills();
    const skillsNames = skills.map((skill) => skill.name);
    console.log(orange(skillsNames.join("\n")) || gray("Навыков нет"));
    process.stdout.write("вы › ");
    continue;
  }

  if (text === "/exit") break;

  if (text === "/reset") {
    agent.reset();
    console.log(gray("Диалог очищен.\n"));
  } else if (text !== "") {
    try {
      const answer = await agent.ask(text);
      console.log("\n" + cyan("агент › ") + answer + "\n");
    } catch (error) {
      console.log(red("Ошибка: " + (error as Error).message) + "\n");
    }
  }

  process.stdout.write("вы › ");
}

input.close();
stopAllMcp();
console.log(gray("Пока!"));
