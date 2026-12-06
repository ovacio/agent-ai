// Положительный список исходников. Ни корень проекта, ни node_modules, ни .env
// не отправляются Docker: контекст формируется заново, без shell/tar на хосте.
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
export const mcpImages = Object.freeze({ time: "personal-agent-mcp-time:local", everything: "personal-agent-mcp-everything:local", probe: "personal-agent-mcp-probe:local" });
export type McpImageName = keyof typeof mcpImages;

function readSource(path: string, maximum = 2 * 1024 * 1024): Buffer {
  let parent = dirname(path);
  while (parent.length >= root.replace(/\/$/, "").length) {
    if (lstatSync(parent).isSymbolicLink()) throw new Error("Ссылка в пути контекста сборки запрещена");
    parent = dirname(parent);
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximum) throw new Error("Небезопасный файл контекста сборки");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

export function mcpBuildFiles(name: McpImageName): Map<string, Buffer> {
  if (!Object.hasOwn(mcpImages, name)) throw new Error("Неизвестный образ MCP");
  const folder = join(root, "mcp", name);
  const files = new Map<string, Buffer>();
  const add = (source: string, target = source) => files.set(target, readSource(join(folder, source)));
  files.set("Dockerfile", readSource(join(root, "sandbox", "mcp-" + name + ".Dockerfile")));
  if (name === "probe") {
    files.set("mcp-probe.py", readSource(join(root, "test", "fixtures", "mcp-probe.py")));
    return files;
  }
  const walk = (directory: string, extension: string) => {
    const full = join(folder, directory);
    const stat = lstatSync(full);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Ссылки в контексте сборки запрещены");
    for (const item of readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (item.name.startsWith(".") || item.name === "__pycache__" || item.name === "node_modules") continue;
      const path = join(directory, item.name);
      if (item.isSymbolicLink()) throw new Error("Ссылки в контексте сборки запрещены");
      if (item.isDirectory()) walk(path, extension);
      else if (item.isFile() && path.endsWith(extension) && !path.endsWith(".test.ts") && !path.endsWith(".spec.ts")) add(path);
    }
  };
  if (name === "time") {
    for (const file of ["pyproject.toml", "uv.lock", "README.md"]) add(file);
    walk("src", ".py");
  } else {
    for (const file of ["package.json", "bun.lock", "index.ts", "version.ts"]) add(file);
    for (const folder of ["server", "tools", "resources", "prompts", "transports"]) walk(folder, ".ts");
    walk("docs", ".md");
    files.set("tsconfig.sandbox.json", readSource(join(root, "sandbox", "tsconfig.mcp.json")));
  }
  if ([...files.keys()].some((name) => name.startsWith("/") || name.split("/").includes("..") || name.includes("\\"))) throw new Error("Некорректный путь контекста");
  return files;
}

export function skillBuildFiles(baseImage: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>([
    ["Dockerfile", Buffer.from(`FROM ${baseImage}\nCOPY skills/ /skills/\nRUN chmod -R a-w /skills\n`)],
    ["skills/.keep", Buffer.alloc(0)],
  ]);
  const folder = join(root, "skills");
  const stat = lstatSync(folder, { throwIfNoEntry: false });
  if (!stat) return files;
  if (!stat.isDirectory()) throw new Error("Каталог исходников навыков должен быть обычной папкой");
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isSymbolicLink()) throw new Error("Ссылки в каталоге исходников навыков запрещены");
    if (!entry.isDirectory()) continue;
    const path = join(folder, entry.name, "SKILL.md");
    if (lstatSync(path, { throwIfNoEntry: false })) {
      files.set("skills/" + entry.name + "/SKILL.md", readSource(path, 1024 * 1024));
    }
  }
  return files;
}

export function packTar(files: ReadonlyMap<string, Buffer>): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  for (const [name, data] of files) {
    if (Buffer.byteLength(name) > 100 || !/^[a-zA-Z0-9_.\/-]+$/.test(name) || name.startsWith("/") || name.split("/").includes("..")) throw new Error("Некорректное имя архива");
    const header = Buffer.alloc(512);
    header.write(name);
    const octal = (value: number, offset: number, length: number) => header.write(value.toString(8).padStart(length - 1, "0") + "\0", offset, length, "ascii");
    octal(0o644, 100, 8); octal(0, 108, 8); octal(0, 116, 8);
    octal(data.length, 124, 12); octal(0, 136, 12);
    header.fill(32, 148, 156); header.write("0", 156);
    header.write("ustar\0", 257); header.write("00", 263);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    const padding = Buffer.alloc((512 - data.length % 512) % 512);
    chunks.push(header, data, padding);
    total += 512 + data.length + padding.length;
    if (total > 8 * 1024 * 1024) throw new Error("Контекст сборки слишком большой");
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}
