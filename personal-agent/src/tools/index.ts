// Список всех инструментов, которые получает агент.
// Чтобы добавить новый инструмент: создай его и допиши сюда.

import { readFileTool, writeFileTool, editFileTool, listDirTool } from "./files.ts";
import { runCommandTool, openTool } from "./shell.ts";
import { loadSkillTool } from "./skills.ts";

export const tools = [readFileTool, writeFileTool, editFileTool, listDirTool, runCommandTool, openTool, loadSkillTool];