import { constants, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";

export const projectRoot = resolve(import.meta.dir, "..");
export const dataDirectory = resolve(process.env.AGENT_DATA_DIR || join(projectRoot, ".agent-memory"));

export function privateDirectory(path = dataDirectory) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (process.platform !== "win32" && ((stat.mode & 0o077) || stat.uid !== process.getuid!()))) {
    throw new Error("Каталог данных агента должен принадлежать владельцу и иметь права 700.");
  }
}

export function privateFile(path: string) {
  closeSync(openSync(path, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 ||
      (process.platform !== "win32" && ((stat.mode & 0o077) || stat.uid !== process.getuid!()))) {
    throw new Error("Файл данных агента должен принадлежать владельцу и иметь права 600.");
  }
}

export function serviceKey(directory = dataDirectory): string {
  privateDirectory(directory);
  const path = join(directory, "service.key");
  if (!existsSync(path)) {
    try { writeFileSync(path, crypto.randomUUID() + crypto.randomUUID(), { flag: "wx", mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  privateFile(path);
  const key = readFileSync(path, "utf8").trim();
  if (!/^[a-f0-9-]{72}$/.test(key)) throw new Error("Некорректный service.key.");
  return key;
}

export function servicePort() {
  const port = Number(process.env.AGENT_PORT || 4317);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("AGENT_PORT должен быть числом от 1024 до 65535.");
  return port;
}
