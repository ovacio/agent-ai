import { constants, closeSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve, join } from "node:path";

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

export function serviceSocket(directory = dataDirectory): string {
  privateDirectory(directory);
  const resolved = realpathSync(directory);
  const uid = process.getuid!();
  for (let parent = resolved; ; parent = dirname(parent)) {
    const stat = lstatSync(parent);
    if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== uid) || ((stat.mode & 0o022) && !(stat.mode & 0o1000))) {
      throw new Error("Путь к сокету агента должен быть защищён от записи посторонними пользователями.");
    }
    if (dirname(parent) === parent) break;
  }
  // Длина адреса Unix-сокета ограничена ОС, поэтому путь к базе туда не входит.
  const tmp = realpathSync("/tmp");
  const temporary = lstatSync(tmp);
  if (!temporary.isDirectory() || temporary.uid !== 0 || !(temporary.mode & 0o1000)) {
    throw new Error("Для сокета агента нужен системный /tmp со sticky bit.");
  }
  const socketDirectory = join(tmp, "personal-agent-" + uid);
  privateDirectory(socketDirectory);
  const name = createHash("sha256").update(resolved).digest("base64url");
  return join(socketDirectory, name + ".sock");
}

export function localSocketInfo(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isSocket() || stat.uid !== process.getuid!())) throw new Error("Небезопасный сокет общего процесса агента.");
  return stat;
}
