import { existsSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Tool } from "./types.ts";

type Skill = { name: string; description: string; path: string };

const skillsFolder = join(process.cwd(), "skills");

export const findSkills = async (): Promise<Skill[]> => {
  const skills: Skill[] = [];

  if (!existsSync(skillsFolder)) {
    return skills;
  }
  if (lstatSync(skillsFolder).isSymbolicLink()) throw new Error("Каталог навыков не должен быть ссылкой");

  const glob = new Bun.Glob("*/SKILL.md");

  for await (const file of glob.scan(skillsFolder)) {
    const path = join(skillsFolder, file);
    if (lstatSync(dirname(path)).isSymbolicLink() || lstatSync(path).isSymbolicLink() ||
        !lstatSync(path).isFile() || lstatSync(path).nlink !== 1 || lstatSync(path).size > 1024 * 1024) {
      throw new Error("Небезопасный файл навыка: " + file);
    }

    const readFileText = await Bun.file(path).text();

    const nameFromFile =
      readFileText.match(/name:\s*(.+)/)?.[1]?.trim() || dirname(file);
    const descriptonFromFile =
      readFileText.match(/description:\s*(.+)/)?.[1]?.trim() || "";

    skills.push({
      name: nameFromFile,
      description: descriptonFromFile,
      path: path,
    });
  }

  return skills;
};

export const loadSkillTool: Tool = {
  name: "load_skill",
  description: "Прочитать полную инструкцию навыка по его имени.",
  parameters: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Имя навыка из списка доступных навыков",
      },
    },
    required: ["name"],
  },

  run: async ({ name }) => {
    const skills = await findSkills();
    const skill = skills.find((s) => s.name === name);
    if (!skill) {
      throw new Error("Навык не найден: " + name);
    }
    return await Bun.file(skill.path).text();
  },
};
