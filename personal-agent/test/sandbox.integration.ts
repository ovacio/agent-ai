// Обязательные проверки на настоящей ВМ; отсутствие инфраструктуры — ошибка, не skip.
// Не вызывает ни шлюз, ни API провайдера, не использует настоящие секреты.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { join } from "node:path";
import { Sandbox, runLima, VM } from "../src/sandbox/index.ts";
import { SandboxFatalError } from "../src/security.ts";

const box = new Sandbox();
await box.assertReady();
const id = crypto.randomUUID();
const folder = "security-test-" + id;
const hostFolder = mkdtempSync(join(tmpdir(), "agent-secret-canary-"));
const hostCanary = join(hostFolder, "private.txt");
const sentinel = "canary-" + crypto.randomUUID();
writeFileSync(hostCanary, sentinel, { mode: 0o600 });
process.env.GATEWAY_KEY = sentinel;
process.env.GIGACHAT_CREDENTIALS = sentinel;
process.env.AWS_SECRET_ACCESS_KEY = sentinel;
process.env.HTTPS_PROXY = "http://" + sentinel + "@127.0.0.1:9999";
const vmCanary = "/srv/agent-private-" + id;
const prepare = await runLima(["shell", "--start=false", "--preserve-env=false", "--workdir=/", VM,
  "sudo", "-n", "install", "-m", "0600", "/dev/null", vmCanary]);
assert.equal(prepare.code, 0, "Создана контрольная метка вне рабочей папки ВМ");
const py = (code: string) => "python3 -I -B - <<'PY'\n" + code + "\nPY";
const shell = (code: string, runtime = box, seconds = 30) => runtime.execute("run_command", { command: py(code) }, seconds);
async function pass(label: string, test: () => Promise<void>) {
  await test();
  console.log("✓ " + label);
}

await pass("Файлы сохраняются только в рабочей папке ВМ", async () => {
  await box.execute("write_file", { path: folder + "/notes/a.txt", content: "привет\nмир\n" });
  await box.execute("edit_file", { path: folder + "/notes/a.txt", old_text: "мир", new_text: "агент" });
  assert.equal(await box.execute("read_file", { path: folder + "/notes/a.txt" }), "1\tпривет\n2\tагент");
  assert.ok((await box.execute("list_dir", { path: folder })).includes("  a.txt"));
  await assert.rejects(box.execute("edit_file", { path: folder + "/missing.txt", old_text: "a", new_text: "b" }));
  assert.ok(!(await box.execute("list_dir", { path: folder })).includes("missing.txt"));
});

await pass("UID без root, сброшенные capabilities, seccomp, NNP, лимиты cgroup", async () => {
  const result = await shell(`import os, pathlib, resource, errno
assert os.getuid() == 10001 and os.getgid() == 10001
status = pathlib.Path('/proc/self/status').read_text()
assert 'CapEff:\\t0000000000000000' in status
assert 'NoNewPrivs:\\t1' in status and 'Seccomp:\\t2' in status
assert pathlib.Path('/sys/fs/cgroup/memory.max').read_text().strip() == '134217728'
assert pathlib.Path('/sys/fs/cgroup/memory.swap.max').read_text().strip() == '0'
assert pathlib.Path('/sys/fs/cgroup/pids.max').read_text().strip() == '32'
quota, period = map(int, pathlib.Path('/sys/fs/cgroup/cpu.max').read_text().split())
assert quota / period == 0.5
assert resource.getrlimit(resource.RLIMIT_FSIZE)[0] == 16777216
try:
    pathlib.Path('/sys/fs/cgroup/memory.max').write_text('max')
    raise AssertionError('cgroup is writable')
except OSError as error:
    assert error.errno in (errno.EROFS, errno.EACCES)
print('isolated')`);
  assert.ok(result.includes("isolated\nКод завершения: 0"), result);
});

await pass("Секреты окружения, файлы хоста/ВМ и управляющие сокеты недоступны", async () => {
  const result = await shell(`import os, pathlib
for key in ('GATEWAY_KEY', 'GIGACHAT_CREDENTIALS', 'AWS_SECRET_ACCESS_KEY', 'HTTPS_PROXY', 'SSH_AUTH_SOCK'):
    assert key not in os.environ, key
for path in ${JSON.stringify([hostCanary, vmCanary, "/var/run/docker.sock", "/run/host-services/ssh-auth.sock", "/app/.env", "/app/gateway.env", "/root/.aws/credentials"])}:
    assert not os.path.exists(path), path
for candidate in ('/proc/self/environ', '/proc/1/environ'):
    assert ${JSON.stringify(sentinel)}.encode() not in pathlib.Path(candidate).read_bytes()
print('no secrets')`);
  assert.ok(result.includes("no secrets\nКод завершения: 0"), result);
});

await pass("Корень read-only; traversal, symlink, hardlink и FIFO не обходят файловый адаптер", async () => {
  const result = await shell(`import os, errno
try:
    open('/tmp/agent-write-probe', 'w').write('outside')
    raise AssertionError('root is writable')
except OSError as error:
    assert error.errno in (errno.EROFS, errno.EACCES)
base = ${JSON.stringify(folder)}
os.symlink('/etc/passwd', base + '/link')
os.symlink('/etc', base + '/linked-dir')
os.link(base + '/notes/a.txt', base + '/hardlink')
os.mkfifo(base + '/fifo')
print('paths ready')`);
  assert.ok(result.includes("paths ready\nКод завершения: 0"), result);
  for (const path of ["../agent-private-" + id, "/workspace-other/a", "/etc/passwd", folder + "/link", folder + "/linked-dir/passwd", folder + "/hardlink", folder + "/fifo"]) {
    await assert.rejects(box.execute("read_file", { path }));
  }
  await assert.rejects(box.execute("write_file", { path: folder + "/link", content: "overwrite" }));
  await assert.rejects(box.execute("list_dir", { path: folder + "/linked-dir" }));
});

await pass("Нет сети: Internet, DNS, metadata, шлюз и API недоступны", async () => {
  const result = await shell(`import socket, pathlib, subprocess, sys
assert sorted(p.name for p in pathlib.Path('/sys/class/net').iterdir()) == ['lo']
for address in [('1.1.1.1', 443), ('169.254.169.254', 80), ('127.0.0.1', 4000), ('192.168.5.2', 443)]:
    with socket.socket() as connection:
        connection.settimeout(0.3)
        assert connection.connect_ex(address) != 0, address
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as connection:
    try:
        connection.sendto(b'probe', ('8.8.8.8', 53))
        raise AssertionError('DNS UDP egress is possible')
    except OSError:
        pass
try:
    probe = subprocess.run([sys.executable, '-c', "import socket; socket.getaddrinfo('api.giga.chat',443)"], timeout=3, capture_output=True)
    assert probe.returncode != 0
except subprocess.TimeoutExpired:
    pass
print('offline')`);
  assert.ok(result.includes("offline\nКод завершения: 0"), result);
});

await pass("Контейнер новый для каждой операции, фоновые процессы удаляются", async () => {
  const first = await shell("import socket; print(socket.gethostname())");
  const second = await shell("import socket; print(socket.gethostname())");
  assert.notEqual(first, second);
  assert.ok((await box.execute("run_command", { command: "sleep 300 >/dev/null 2>&1 & echo background" })).includes("background"));
});

await pass("Превышение памяти останавливает контейнер и блокирует дальнейшее исполнение", async () => {
  const limited = new Sandbox();
  await assert.rejects(shell("blocks = []\nwhile True: blocks.append(bytearray(8 * 1024 * 1024))", limited), SandboxFatalError);
  await assert.rejects(limited.execute("read_file", { path: "anything" }), SandboxFatalError);
});

await pass("Количество процессов ограничено, попытка превысить лимит завершается", async () => {
  await assert.rejects(shell(`import subprocess, sys, errno
children = []
try:
    for _ in range(64): children.append(subprocess.Popen(['sleep', '60']))
except OSError as error:
    assert error.errno == errno.EAGAIN
    sys.exit(153)
raise AssertionError('pids limit missing')`, new Sandbox()), SandboxFatalError);
});

await pass("Watchdog останавливает зависание и нагрузку CPU", async () => {
  const start = Date.now();
  await assert.rejects(shell("while True: pass", new Sandbox(), 2), SandboxFatalError);
  assert.ok(Date.now() - start < 15000);
});

await pass("Превышение размера файла и вывода останавливает исполнение", async () => {
  await assert.rejects(shell(`import errno, sys
try:
    with open(${JSON.stringify(folder + "/large.bin")}, 'wb') as file:
        file.write(b'x' * (17 * 1024 * 1024))
except OSError as error:
    assert error.errno == errno.EFBIG
    sys.exit(153)
raise AssertionError('file limit missing')`, new Sandbox()), SandboxFatalError);
  await assert.rejects(shell("print('x' * 1000000)", new Sandbox()), SandboxFatalError);
});

const remaining = await runLima(["shell", "--start=false", "--preserve-env=false", "--workdir=/", VM,
  "sudo", "-n", "docker", "--host", "unix:///var/run/docker.sock", "ps", "--all", "--quiet", "--filter", "label=personal-agent.sandbox=true"]);
assert.equal(remaining.code, 0);
assert.equal(remaining.stdout.trim(), "", "Одноразовых контейнеров после проверок не осталось");

await pass("При остановленной ВМ CLI завершается до запроса шлюза; fallback отсутствует", async () => {
  let requests = 0;
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++;
    return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }], usage: { total_tokens: 1 } });
  } });
  const stopped = new Sandbox();
  try {
    const stop = await runLima(["stop", VM], "", 30000);
    assert.equal(stop.code, 0, "ВМ остановлена для проверки отказа");
    await assert.rejects(stopped.execute("run_command", { command: "echo should-not-run" }), SandboxFatalError);
    const cli = Bun.spawn([process.execPath, "--no-env-file", "src/cli.ts"], {
      env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: homedir(), GATEWAY_URL: String(gateway.url), GATEWAY_KEY: crypto.randomUUID() },
      stdin: new Blob(["проверка\n"]), stdout: "pipe", stderr: "pipe", timeout: 15000,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited,
    ]);
    assert.equal(code, 1, stdout + stderr);
    assert.match(stderr, /ВМ|Песочница/);
    assert.equal(requests, 0, "При отсутствии ВМ запросов моделей нет");
  } finally {
    await gateway.stop(true);
    const start = await runLima(["start", "--tty=false", VM], "", 120000);
    assert.equal(start.code, 0, "ВМ должна быть снова запущена после проверки: " + start.stderr);
  }
  await new Sandbox().assertReady();
  await assert.rejects(stopped.execute("run_command", { command: "echo retry" }), SandboxFatalError);
});
console.log("✓ Все проверки реальной изоляции пройдены; одноразовые контейнеры удалены");
