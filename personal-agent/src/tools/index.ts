// Список всех инструментов, которые получает агент.
// Чтобы добавить новый инструмент: создай его и допиши сюда.

import {
  readFileTool,
  writeFileTool,
  editFileTool,
  listDirTool,
} from "./files.ts";
import { runCommandTool } from "./shell.ts";
import { loadSkillTool } from "./skills.ts";
import {
  smartHomeDeviceTool,
  smartHomeInfoTool,
  smartHomeScenarioTool,
} from "./smarthome.ts";
import { webSearchTool } from "./web.ts";

export const tools = [
  readFileTool,
  writeFileTool,
  editFileTool,
  listDirTool,
  runCommandTool,
  loadSkillTool,
  smartHomeDeviceTool,
  smartHomeInfoTool,
  smartHomeScenarioTool,
  webSearchTool,
];
