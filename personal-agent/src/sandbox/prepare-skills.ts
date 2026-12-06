// Явная команда оператора. При запуске и работе агент читает только образ в Lima.
import { IMAGE, SKILLS_IMAGE, VM, runLima, sandbox } from "./index.ts";
import { packTar, skillBuildFiles } from "./mcp-build-context.ts";

export async function prepareSkills(): Promise<void> {
  await sandbox.assertReady();
  const archive = packTar(skillBuildFiles(IMAGE));
  const result = await runLima(["shell", "--start=false", "--preserve-env=false", "--workdir=/", VM, "sh", "-c",
    "base64 -d | sudo -n docker --host unix:///var/run/docker.sock build --pull=false --network=none --tag " + SKILLS_IMAGE + " -"],
    archive.toString("base64"), 120000);
  if (result.code || result.timedOut || result.overflow) {
    console.error((result.stdout + result.stderr).slice(-12000));
    throw new Error("Не удалось подготовить образ навыков в Lima.");
  }
  console.log("✓ Навыки подготовлены в Lima: " + await sandbox.assertReady(SKILLS_IMAGE));
}

if (import.meta.main) await prepareSkills();
