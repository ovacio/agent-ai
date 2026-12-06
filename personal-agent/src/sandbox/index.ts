import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { SandboxFatalError } from "../security.ts";
import type { BrokerGrant } from "../integrations/gateway.ts";

export const VM = "agent-sandbox";
export const IMAGE = "python:3.13-alpine";
export const SKILLS_IMAGE = "personal-agent-skills:local";
export const WORKSPACE = "/srv/agent-workspace";
const worker = readFileSync(new URL("./worker.py", import.meta.url), "utf8");
const mcpWorker = readFileSync(new URL("./mcp-worker.py", import.meta.url), "utf8");
export type WorkspaceAccess = "none" | "read-only" | "read-write";
export type McpRequest = { command: readonly string[]; allowedTools: readonly string[]; action: "list" | "call"; tool?: string; arguments?: object };
export const limits = Object.freeze({ memory: "128m", cpus: "0.5", pids: 32, seconds: 30, output: 65536, file: 16 * 1024 * 1024 });
const skillOutputLimit = 6 * 1024 * 1024 + 128; // До 1 МиБ текста с JSON-экранированием.

export type SpawnLima = (args: string[], options: SpawnOptionsWithoutStdio & { stdio: ["pipe", "pipe", "pipe"] }) => ChildProcessWithoutNullStreams;

export type Result = { code: number; stdout: string; stderr: string; timedOut?: boolean; overflow?: boolean };
export type Exchange = (request: unknown, signal: AbortSignal) => Promise<object>;
export type Transport = (args: string[], input?: string, timeoutMs?: number, maxOutput?: number, exchange?: Exchange) => Promise<Result>;

// Ожидание прекращается, даже если коннектор проигнорировал AbortSignal.
// Сам сигнал отзывает право и отменяет HTTP-запрос исправного коннектора.
function exchangeUntilAbort(exchange: Exchange, request: unknown, signal: AbortSignal): Promise<object> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(new SandboxFatalError("Канал MCP закрыт или истекло время ожидания."));
    if (signal.aborted) { aborted(); return; }
    signal.addEventListener("abort", aborted, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return exchange(request, signal);
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}

// Только доверенный транспорт Lima на хосте. Ни shell, ни env приложения не наследуются.
export const createLimaTransport = (
  startProcess: SpawnLima = (args, options) => spawn("limactl", args, options),
): Transport => (args, input = "", timeoutMs = 10000, maxOutput = limits.output, exchange) => new Promise((resolve, reject) => {
  const program = startProcess(["--tty=false", ...args], {
    shell: false,
    detached: process.platform !== "win32",
    cwd: "/",
    env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", HOME: homedir(), LANG: "C.UTF-8" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const out: Buffer[] = [], err: Buffer[] = [];
  let size = 0, timedOut = false, overflow = false;
  let pending = Buffer.alloc(0), sequence = 0, finished = false, closed = false;
  let protocolError = false;
  let frames = Promise.resolve();
  const controller = new AbortController();
  const kill = () => {
    controller.abort();
    if (closed) return;
    try {
      if (process.platform !== "win32" && program.pid) process.kill(-program.pid, "SIGKILL");
      else program.kill("SIGKILL");
    } catch { program.kill("SIGKILL"); }
    program.stdin.destroy();
    program.stdout.destroy();
    program.stderr.destroy();
  };
  const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
  const collect = (target: Buffer[], chunk: Buffer) => {
    const available = Math.max(0, maxOutput - size);
    if (available) target.push(chunk.subarray(0, available));
    size += chunk.length;
    if (size > maxOutput) { overflow = true; kill(); }
  };
  program.stdout.on("data", (chunk: Buffer) => {
    if (!exchange) { collect(out, chunk); return; }
    size += chunk.length;
    if (size > maxOutput) { overflow = true; kill(); return; }
    pending = Buffer.concat([pending, chunk]);
    let newline: number;
    while ((newline = pending.indexOf(10)) !== -1) {
      const line = pending.subarray(0, newline);
      pending = pending.subarray(newline + 1);
      frames = frames.then(async () => {
        if (protocolError || timedOut || overflow) return;
        const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
        if (finished || !value || typeof value !== "object" || Array.isArray(value)) throw new Error();
        if (Object.hasOwn(value, "broker")) {
          if (closed) throw new Error("Запрос брокеру после закрытия канала");
          if (Object.keys(value).length !== 2 || !Number.isSafeInteger(value.id) || value.id !== ++sequence || sequence > 4) throw new Error();
          let reply: object;
          try { reply = { id: value.id, result: await exchangeUntilAbort(exchange, value.broker, controller.signal) }; }
          catch { reply = { id: value.id, error: "Broker request denied or unavailable" }; }
          if (controller.signal.aborted) throw new Error("Запрос брокеру отменён");
          const serialized = JSON.stringify(reply) + "\n";
          if (Buffer.byteLength(serialized) > 32768) throw new Error();
          if (!closed && !timedOut && !overflow) program.stdin.write(serialized);
        } else {
          if (Object.keys(value).length !== 1 || !(Object.hasOwn(value, "result") || typeof value.error === "string")) throw new Error();
          out.push(line);
          finished = true;
          if (!closed) program.stdin.end();
        }
      }).catch(() => { protocolError = true; kill(); });
    }
  });
  program.stderr.on("data", (chunk: Buffer) => collect(err, chunk));
  program.stdin.on("error", () => {}); // EPIPE после досрочной остановки контейнера
  program.on("error", () => { closed = true; controller.abort(); clearTimeout(timer); reject(new SandboxFatalError("Lima недоступна. Исполнение остановлено.")); });
  program.on("close", async (code) => {
    // После закрытия процесса новые/отложенные запросы больше не исполняются.
    // Сначала отзываем права, затем ждём уже ограниченные этим сигналом фреймы.
    closed = true;
    clearTimeout(timer);
    controller.abort();
    await frames;
    if (exchange && (protocolError || pending.length || !finished)) {
      reject(new SandboxFatalError("Некорректный канал управления MCP. Исполнение остановлено."));
      return;
    }
    resolve({ code: code ?? 137, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString(), timedOut, overflow });
  });
  if (exchange) program.stdin.write(input + "\n");
  else program.stdin.end(input);
});

export const runLima = createLimaTransport();

const vmArgs = (...command: string[]) => ["shell", "--start=false", "--preserve-env=false", "--workdir=/", VM, ...command];
const dockerArgs = (...args: string[]) => vmArgs("sudo", "-n", "docker", "--host", "unix:///var/run/docker.sock", ...args);
class ToolInputError extends Error {}

export function validateInstance(instance: any) {
  const c = instance?.config;
  if (instance?.name !== VM || instance.status !== "Running" || !instance.hostname ||
      !["vz", "qemu"].includes(instance.vmType) || !c ||
      (c.mounts != null && (!Array.isArray(c.mounts) || c.mounts.length)) || c.ssh?.forwardAgent !== false ||
      c.ssh?.forwardX11 !== false || c.propagateProxyEnv !== false || (c.env && Object.keys(c.env).length) ||
      (c.additionalDisks && c.additionalDisks.length) || (c.blockDevices && c.blockDevices.length) ||
      (c.copyToHost && c.copyToHost.length) ||
      (c.portForwards ?? []).some((p: any) => !p.ignore)) {
    throw new SandboxFatalError("Требуется запущенная отдельная ВМ agent-sandbox без общих папок, проброса портов, SSH-агента и окружения.");
  }
}

export function containerArgs(name: string, image: string, seconds: number = limits.seconds,
  options: { workspace?: WorkspaceAccess; adapter?: "files" | "mcp" } = {}): string[] {
  const workspace = options.workspace ?? "read-write";
  return ["run", "--rm", "--pull=never", "--name", name, "--label", "personal-agent.sandbox=true",
    "--network=none", "--user=10001:10001", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges:true",
    "--ipc=none", "--pids-limit=" + limits.pids, "--memory=" + limits.memory, "--memory-swap=" + limits.memory,
    "--cpus=" + limits.cpus, "--ulimit", "cpu=" + seconds + ":" + seconds,
    "--ulimit", "nofile=128:128", "--ulimit", "nproc=32:32", "--ulimit", "fsize=" + limits.file + ":" + limits.file,
    "--ulimit", "core=0:0", "--restart=no", "--log-driver=none", "--stop-timeout=1",
    ...(workspace === "none" ? [] : ["--mount", "type=bind,src=" + WORKSPACE + ",dst=/workspace,bind-propagation=rprivate" + (workspace === "read-only" ? ",readonly" : "")]),
    "--workdir=/workspace", "--env=HOME=/workspace", "--env=TMPDIR=/workspace",
    "--entrypoint=python3", "-i", image, "-I", "-B", "-c", options.adapter === "mcp" ? mcpWorker : worker];
}

// Watchdog находится ВНЕ контейнера: код агента не может остановить его сигналом.
// Он уберёт контейнер и при обрыве CLI/SSH. Хост дополнительно проверяет удаление.
const watchdog = `
name=$1; seconds=$2; shift 2
cleanup() { sudo -n docker --host unix:///var/run/docker.sock rm --force "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
trap 'exit 124' HUP INT TERM
timeout --signal=TERM --kill-after=2s "$seconds" sudo -n docker --host unix:///var/run/docker.sock "$@"
code=$?
exit "$code"
`;

export class Sandbox {
  private failure: SandboxFatalError | undefined;
  private busy = false;
  constructor(private transport: Transport = runLima) {}

  private halt(message: string): never {
    this.failure = new SandboxFatalError(message);
    throw this.failure;
  }

  private async checked(args: string[], error = "Песочница недоступна или проверка защиты не пройдена. Исполнение остановлено.") {
    const result = await this.transport(args);
    if (result.code || result.timedOut || result.overflow) this.halt(error);
    return result.stdout;
  }

  async assertReady(imageReference = IMAGE): Promise<string> {
    if (this.failure) throw this.failure;
    try {
      const instance = JSON.parse(await this.checked(["list", VM, "--json"]));
      validateInstance(instance);
      const info = JSON.parse(await this.checked(dockerArgs("info", "--format", "{{json .}}")));
      if (info.OSType !== "linux" || info.Name !== instance.hostname || info.CgroupVersion !== "2" ||
          ![info.MemoryLimit, info.SwapLimit, info.CpuCfsQuota, info.CpuCfsPeriod, info.PidsLimit].every((value) => value === true) ||
          !info.SecurityOptions?.some((s: string) => s.startsWith("name=seccomp,") && s.includes("profile=builtin")) ||
          info.Warnings?.some((s: string) => /no .*limit support|no cpu .*support/i.test(s))) {
        this.halt("ВМ не обеспечивает seccomp и cgroup v2 с лимитами ресурсов.");
      }
      const workspace = await this.checked(vmArgs("sh", "-c", 'test ! -L /srv/agent-workspace && stat -c "%u:%g:%a:%F" /srv/agent-workspace'));
      if (workspace.trim() !== "10001:10001:700:directory") this.halt("Рабочая папка ВМ имеет небезопасные права.");
      const image = JSON.parse(await this.checked(dockerArgs("image", "inspect", imageReference),
        imageReference === SKILLS_IMAGE ? "Образ навыков недоступен. Выполните bun run sandbox:prepare-skills." : undefined));
      if (image.length !== 1 || !/^sha256:[a-f0-9]{64}$/.test(image[0]?.Id) || image[0]?.Config?.Volumes && Object.keys(image[0].Config.Volumes).length) {
        this.halt("Образ песочницы отсутствует или содержит дополнительные тома.");
      }
      return image[0].Id; // Дальше используем неизменяемый ID, не изменяемый тег.
    } catch (error) {
      if (error instanceof SandboxFatalError) { this.failure = error; throw error; }
      this.halt("Не удалось проверить песочницу. Исполнение остановлено.");
    }
  }

  async execute(operation: string, args: object, seconds: number = limits.seconds): Promise<string> {
    if (this.failure) throw this.failure;
    const skill = operation === "list_skills" || operation === "load_skill";
    if (!skill && !["read_file", "write_file", "edit_file", "list_dir", "run_command"].includes(operation)) throw new Error("Инструмент запрещён");
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > limits.seconds) throw new Error("Некорректный лимит времени");
    const input = JSON.stringify({ operation, args });
    if (Buffer.byteLength(input) > 2 * 1024 * 1024) throw new Error("Слишком большой запрос");
    const result = await this.runContainer(skill ? SKILLS_IMAGE : IMAGE, input, seconds, {
      adapter: "files", workspace: skill ? "none" : "read-write",
      output: operation === "load_skill" ? skillOutputLimit : limits.output,
    });
    if (operation === "run_command") return (result.stdout + result.stderr).trim() + "\nКод завершения: " + result.code;
    const response = this.parseResponse(result);
    if (typeof response !== "string") this.halt("Некорректный ответ адаптера песочницы.");
    return response;
  }

  async mcp(image: string, request: McpRequest, workspace: WorkspaceAccess = "none", broker?: BrokerGrant): Promise<unknown> {
    if (this.failure) throw this.failure;
    if (!["none", "read-only", "read-write"].includes(workspace)) throw new Error("Некорректное разрешение рабочей папки");
    if (request.action === "list" && (workspace === "read-write" || broker)) this.halt("MCP discovery не получает запись или брокер.");
    const input = JSON.stringify({ ...request, brokerOperation: broker?.operation });
    if (Buffer.byteLength(input) > 65536) throw new Error("Слишком большой запрос MCP");
    const exchange: Exchange = async (value, signal) => {
      if (!broker || request.action !== "call") throw new Error("Брокер запрещён");
      return broker.exchange(value, signal);
    };
    return this.parseResponse(await this.runContainer(image, input, limits.seconds, { adapter: "mcp", workspace, exchange }));
  }

  private parseResponse(result: Result): unknown {
    if (result.code !== 0) this.halt("Адаптер песочницы аварийно завершился.");
    let response;
    try { response = JSON.parse(result.stdout); } catch { this.halt("Некорректный ответ адаптера песочницы."); }
    if (!response || Array.isArray(response) || Object.keys(response).length !== 1) this.halt("Некорректный ответ адаптера песочницы.");
    if (typeof response.error === "string") throw new ToolInputError(response.error);
    if (!Object.hasOwn(response, "result")) this.halt("Некорректный ответ адаптера песочницы.");
    return response.result;
  }

  private async runContainer(imageReference: string, input: string, seconds: number,
    options: { adapter: "files" | "mcp"; workspace: WorkspaceAccess; exchange?: Exchange; output?: number }): Promise<Result> {
    if (this.failure) throw this.failure;
    if (this.busy) this.halt("Параллельное исполнение в одной песочнице запрещено.");
    this.busy = true;
    const name = "agent-task-" + crypto.randomUUID();
    let started = false;
    try {
      const image = await this.assertReady(imageReference);
      started = true;
      const result = await this.transport(vmArgs("sh", "-c", watchdog, "watchdog", name, String(seconds), ...containerArgs(name, image, seconds, options)),
        input, (seconds + 10) * 1000, options.output ?? limits.output, options.exchange);
      if (result.timedOut || result.overflow || result.code >= 124) {
        this.halt("Исполнение остановлено: превышен лимит ресурсов/времени/вывода или контейнер недоступен (код " + result.code + ").");
      }
      return result;
    } catch (error) {
      if (error instanceof SandboxFatalError) this.failure = error;
      else if (!(error instanceof ToolInputError)) this.halt("Потеряна связь с песочницей. Исполнение остановлено.");
      throw error;
    } finally {
      try {
        if (started) {
          const cleanup = await this.transport(dockerArgs("rm", "--force", name));
          if (cleanup.timedOut || cleanup.overflow || (cleanup.code && !/No such container/i.test(cleanup.stderr))) {
            this.halt("Не удалось подтвердить удаление контейнера. Исполнение остановлено.");
          }
        }
      } catch {
        this.halt("Потеряна связь с песочницей при удалении контейнера. Исполнение остановлено.");
      } finally { this.busy = false; }
    }
  }
}

export const sandbox = new Sandbox();
