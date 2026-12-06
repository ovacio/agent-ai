// Политики и остановка при отказах. Настоящие границы ядра Linux проверяет integration.
import assert from "node:assert/strict";
import { Sandbox, SKILLS_IMAGE, containerArgs, validateInstance, limits, sandbox, type Result, type Transport } from "../src/sandbox/index.ts";
import { SandboxFatalError, setApprovalHandler } from "../src/security.ts";
import { runCommandTool, openTool } from "../src/tools/shell.ts";
import { writeFileTool, editFileTool } from "../src/tools/files.ts";
import { connectAllMcp, connectServer } from "../src/tools/mcp.ts";
import { safePath } from "../src/tools/types.ts";
import { findSkills, loadSkillTool } from "../src/tools/skills.ts";

const instance = () => ({ name: "agent-sandbox", hostname: "lima-agent-sandbox", status: "Running", vmType: "vz",
  config: { ssh: { forwardAgent: false, forwardX11: false }, propagateProxyEnv: false, portForwards: [{ ignore: true }] } });
const info = () => ({ Name: "lima-agent-sandbox", OSType: "linux", CgroupVersion: "2", MemoryLimit: true, SwapLimit: true,
  CpuCfsQuota: true, CpuCfsPeriod: true, PidsLimit: true, SecurityOptions: ["name=seccomp,profile=builtin"] });
const image = "sha256:" + "a".repeat(64);
const ok = (stdout = ""): Result => ({ code: 0, stdout, stderr: "" });
function fake(options: { failure?: Result; cleanupFailure?: boolean; metadata?: any; dockerInfo?: any; rejectRun?: boolean } = {}) {
  const calls: { args: string[]; input?: string }[] = [];
  const transport: Transport = async (args, input) => {
    calls.push({ args, input });
    if (args[0] === "list") return ok(JSON.stringify(options.metadata ?? instance()));
    if (args.includes("info")) return ok(JSON.stringify(options.dockerInfo ?? info()));
    if (args.some((s) => s.includes("stat -c"))) return ok("10001:10001:700:directory\n");
    if (args.includes("inspect")) return ok(JSON.stringify([{ Id: image, Config: {} }]));
    if (args.includes("run")) {
      if (options.rejectRun) throw new Error("transport disconnected");
      return options.failure ?? ok(JSON.stringify({ result: "готово" }));
    }
    if (args.includes("rm")) return options.cleanupFailure
      ? { code: 1, stdout: "", stderr: "daemon disconnected" }
      : { code: 1, stdout: "", stderr: "Error: No such container: test" };
    throw new Error("Неожиданный вызов транспорта");
  };
  return { calls, box: new Sandbox(transport) };
}

validateInstance(instance()); // Пустые mounts опускаются Lima в JSON (omitempty).
for (const change of [
  { status: "Stopped" }, { name: "desktop-linux" }, { vmType: "krunkit" }, { config: {} },
  { config: { ...instance().config, mounts: [{ location: "~" }] } },
  { config: { ...instance().config, env: { SECRET: "x" } } },
  { config: { ...instance().config, ssh: { forwardAgent: true } } },
  { config: { ...instance().config, portForwards: [{ guestSocket: "/var/run/docker.sock" }] } },
  { config: { ...instance().config, copyToHost: [{ guest: "/tmp/a", host: "/tmp/b" }] } },
]) assert.throws(() => validateInstance({ ...instance(), ...change }), SandboxFatalError);

for (const path of ["../workspace-leak/a", "/workspace-leak/a", "/etc/passwd", "a/../../secret", "a\\..\\secret", "a\0"]) {
  assert.throws(() => safePath(path));
}
assert.equal(safePath("/workspace/notes/a.txt"), "notes/a.txt");

const args = containerArgs("test", image);
for (const flag of ["--rm", "--pull=never", "--network=none", "--user=10001:10001", "--read-only", "--cap-drop=ALL",
  "--security-opt=no-new-privileges:true", "--memory=128m", "--memory-swap=128m", "--cpus=0.5", "--pids-limit=32",
  "--ipc=none", "--restart=no", "--log-driver=none", "--entrypoint=python3"]) assert.ok(args.includes(flag), flag);
assert.equal(args.filter((s) => s === "--mount").length, 1);
assert.ok(!args.some((s) => /privileged|docker\.sock|host\.docker|gateway\.env/.test(s)));
assert.ok(args.includes(image));

const normal = fake();
assert.equal(await normal.box.execute("read_file", { path: "hello" }), "готово");
const run = normal.calls.find((call) => call.args.includes("run"))!;
assert.ok(run.args.includes("--start=false") && run.args.includes("--preserve-env=false"));
assert.ok(run.args.some((s) => s.includes("timeout --signal=TERM")), "Watchdog выполняется снаружи контейнера");
assert.deepEqual(JSON.parse(run.input!), { operation: "read_file", args: { path: "hello" } });
assert.ok(normal.calls.at(-1)!.args.includes("rm"));

const skill = { name: "sandbox-skill", description: "Данные из образа" };
const skillList = fake({ failure: ok(JSON.stringify({ result: JSON.stringify([skill]) })) });
const skillText = fake({ failure: ok(JSON.stringify({ result: "Инструкция из образа" })) });
const execute = sandbox.execute;
try {
  sandbox.execute = skillList.box.execute.bind(skillList.box);
  assert.deepEqual(await findSkills(), [skill]);
  sandbox.execute = skillText.box.execute.bind(skillText.box);
  assert.equal(await loadSkillTool.run({ name: skill.name, path: ".env" }), "Инструкция из образа");
} finally { sandbox.execute = execute; }
for (const [fixture, operation, input] of [
  [skillList, "list_skills", {}], [skillText, "load_skill", { name: skill.name }],
] as const) {
  assert.ok(fixture.calls.some(({ args }) => args.includes("inspect") && args.includes(SKILLS_IMAGE)));
  const skillRun = fixture.calls.find(({ args }) => args.includes("run"))!;
  assert.deepEqual(JSON.parse(skillRun.input!), { operation, args: input });
  assert.ok(skillRun.args.includes("--read-only") && skillRun.args.includes("--network=none"));
  assert.ok(skillRun.args.includes(image) && !skillRun.args.includes("--mount"));
}

for (const failure of [
  { ...ok(), code: 125 }, { ...ok(), code: 137 }, { ...ok(), code: 152 }, { ...ok(), code: 153 },
  { ...ok(), timedOut: true }, { ...ok(), overflow: true }, { ...ok("broken JSON") },
]) {
  const broken = fake({ failure });
  await assert.rejects(broken.box.execute("read_file", {}), SandboxFatalError);
  assert.ok(broken.calls.at(-1)!.args.includes("rm"));
  const count = broken.calls.length;
  await assert.rejects(broken.box.execute("run_command", { command: "echo bypass" }), SandboxFatalError);
  assert.equal(broken.calls.length, count, "После отказа запрещены повторы и fallback");
}
await assert.rejects(fake({ cleanupFailure: true }).box.execute("read_file", {}), SandboxFatalError);
await assert.rejects(fake({ rejectRun: true }).box.execute("read_file", {}), SandboxFatalError);
const missingFile = fake({ failure: ok(JSON.stringify({ error: "file not found" })) });
await assert.rejects(missingFile.box.execute("read_file", {}), (error) => error instanceof Error && !(error instanceof SandboxFatalError));
assert.equal(await missingFile.box.assertReady(), image, "Обычная ошибка файла не ослабляет и не отключает песочницу");
await assert.rejects(fake({ dockerInfo: { ...info(), PidsLimit: false } }).box.assertReady(), SandboxFatalError);
const absent = new Sandbox(async () => { throw new Error("no VM"); });
await assert.rejects(absent.execute("run_command", { command: "echo unsafe" }), SandboxFatalError);
await assert.rejects(fake().box.execute("open", {}), /запрещён/);
await assert.rejects(fake().box.execute("run_command", {}, limits.seconds + 1), /лимит/);

// Проверяем настоящие обёртки инструментов: отказ не должен доходить до транспорта.
const original = sandbox.execute;
let executions = 0;
sandbox.execute = async () => { executions++; return "ok"; };
try {
  setApprovalHandler(async () => false);
  await assert.rejects(runCommandTool.run({ command: "echo ok; rm -rf notes", approved: true }), /не подтверждено/);
  await assert.rejects(writeFileTool.run({ path: "hello", content: "data", approved: true }), /не подтверждено/);
  await assert.rejects(editFileTool.run({ path: "hello", old_text: "a", new_text: "b" }), /не подтверждено/);
  assert.equal(executions, 0);
  let preview = "";
  setApprovalHandler(async ({ details }) => { preview = details; return true; });
  await runCommandTool.run({ command: "echo 'test'; printf second" });
  assert.equal(preview, JSON.stringify({ command: "echo 'test'; printf second" }));
  assert.equal(executions, 1);
  await assert.rejects(openTool.run({ target: "https://api.giga.chat" }), /запрещён/);
  await assert.rejects(connectServer({ name: "test", command: "sh" } as any), SandboxFatalError);
  assert.deepEqual(await connectAllMcp(() => {}, undefined, []), []);
} finally {
  sandbox.execute = original;
  setApprovalHandler(async () => false);
}
console.log("✓ Политики ВМ, контейнера, путей, подтверждений и остановки при отказах");
