import { existsSync, lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { calendarText, record } from "./calendar.ts";
import { readLocalJson } from "./calendar-config.ts";
import { uuid, type GroupProfile, type SavedGroup } from "./external-calendar.ts";

function parseGroup(value: unknown): SavedGroup {
  if (!record(value) || Object.keys(value).length !== 4 || !uuid(value.id) || !uuid(value.facultyId)) throw new Error("ТГУ: повреждён профиль группы.");
  return Object.freeze({ id: value.id, facultyId: value.facultyId, name: calendarText(value.name, 500), facultyName: calendarText(value.facultyName, 500) });
}

export function memoryGroupProfile(initial?: SavedGroup): GroupProfile {
  let value = initial ? parseGroup(initial) : undefined;
  return { read: () => value, save: (group) => { value = parseGroup(group); } };
}

// Настройка владельца отдельно от модельной истории и внешних данных.
export class FileGroupProfile implements GroupProfile {
  constructor(private readonly root: string) { this.read(); }
  private directory(create = false): string | undefined {
    const directory = join(this.root, ".local");
    if (!existsSync(directory) && create && !lstatSync(directory, { throwIfNoEntry: false })) mkdirSync(directory, { mode: 0o700 });
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid!()))) throw new Error("ТГУ: .local должен быть личным каталогом с правами 700 без ссылок.");
    return directory;
  }
  read(): SavedGroup | undefined {
    const directory = this.directory();
    if (!directory) return undefined;
    const path = join(directory, "tsu-group.json");
    if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
    return parseGroup(readLocalJson(path, true));
  }
  save(input: SavedGroup): void {
    const group = parseGroup(input);
    const directory = this.directory(true)!;
    this.read(); // Повреждение/ссылки не перезаписываем автоматически.
    const temporary = join(directory, "tsu-group-" + crypto.randomUUID() + ".tmp");
    writeFileSync(temporary, JSON.stringify(group) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temporary, join(directory, "tsu-group.json"));
  }
}
