// Только явная команда оператора. CLI агента ничего не устанавливает и не собирает.
import { sandbox, runLima, VM } from "./index.ts";
import { mcpBuildFiles, mcpImages, packTar, type McpImageName } from "./mcp-build-context.ts";
import { prepareSkills } from "./prepare-skills.ts";

await prepareSkills();
const targets: McpImageName[] = process.argv.includes("--test-fixtures") ? ["time", "everything", "probe"] : ["time", "everything"];
for (const name of targets) {
  const files = mcpBuildFiles(name);
  const archive = packTar(files);
  console.log("Сборка " + mcpImages[name] + " в отдельной ВМ: " + files.size + " разрешённых файлов, " + archive.length + " байт.");
  const result = await runLima(["shell", "--start=false", "--preserve-env=false", "--workdir=/", VM,
    "sh", "-c", "base64 -d | sudo -n docker --host unix:///var/run/docker.sock build --force-rm --network=host --tag " + mcpImages[name] + " -"],
    archive.toString("base64"), 10 * 60 * 1000, 1024 * 1024);
  if (result.code || result.timedOut || result.overflow) {
    console.error((result.stdout + result.stderr).slice(-12000));
    throw new Error("Образ MCP не собран: " + name + ". Автозапуск вне песочницы запрещён.");
  }
  const id = await sandbox.assertReady(mcpImages[name]);
  console.log("✓ " + name + " подготовлен: " + id);
}
