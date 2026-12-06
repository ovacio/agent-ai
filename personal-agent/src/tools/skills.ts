import { sandbox } from "../sandbox/index.ts";
import type { Tool } from "./types.ts";

type Skill = { name: string; description: string };

export const findSkills = async (): Promise<Skill[]> => JSON.parse(await sandbox.execute("list_skills", {}));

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

  run: async ({ name }) => sandbox.execute("load_skill", { name }),
};
