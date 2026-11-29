import assert from "node:assert/strict";
import { connectServer, connectAllMcp, stopAllMcp } from "../src/tools/mcp.ts";
import { loadMcpPolicies, parseMcpPolicies } from "../src/sandbox/mcp-policy.ts";
import { containerArgs, type McpRequest, type WorkspaceAccess } from "../src/sandbox/index.ts";
import { mcpBuildFiles, packTar } from "../src/sandbox/mcp-build-context.ts";
import { SandboxFatalError, setApprovalHandler } from "../src/security.ts";

const image = "sha256:" + "b".repeat(64);
const policy = { name: "test", image: "test-mcp:local", command: ["/usr/bin/server"], workspace: "none", tools: { probe: { approval: false } } };
const parse = (server: object) => parseMcpPolicies({ servers: [server] })[0];
const configured = loadMcpPolicies();
assert.deepEqual(configured.map((p) => p.name), ["time", "everything"]);
assert.ok(configured.every((p) => p.workspace === "none"));
assert.ok(configured.every((p) => !Object.hasOwn(p.tools, "get-env") && !Object.hasOwn(p.tools, "trigger-sampling-request")));
for (const changes of [
  { env: { GATEWAY_KEY: "secret" } }, { url: "https://example.com/mcp" }, { image: "--privileged" },
  { image: "https://api.giga.chat" }, { command: "sh" }, { command: ["relative-command"] },
  { workspace: "host" }, { workspace: "read-write" }, { tools: {} }, { tools: { probe: {} } },
  { tools: { "../secret": { approval: false } } }, { tools: { probe: { approval: false, env: {} } } },
  { tools: { probe: { approval: false, broker: "fetch" } } },
  { tools: { probe: { approval: false, broker: "calendar.create_event" } } },
]) assert.throws(() => parse({ ...policy, ...changes }), SandboxFatalError);
assert.throws(() => parseMcpPolicies({ servers: [policy, policy] }), SandboxFatalError);

const calls: { image: string; request: McpRequest; workspace?: WorkspaceAccess }[] = [];
const backend = {
  assertReady: async (reference?: string) => { assert.equal(reference, policy.image); return image; },
  mcp: async (id: string, request: McpRequest, workspace?: WorkspaceAccess) => {
    calls.push({ image: id, request, workspace });
    return request.action === "list" ? [{ name: "probe", description: "probe", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] : "MCP result";
  },
};
const tools = await connectServer(parse(policy), backend);
assert.equal(tools[0].name, "test__probe");
assert.equal(await tools[0].run({ value: 42, image: "attacker:latest", method: "sampling/createMessage" }), "MCP result");
assert.equal(calls[1].image, image);
assert.deepEqual(calls[1].request.command, ["/usr/bin/server"]);
assert.equal(calls[1].request.action, "call");
assert.equal(calls[1].request.tool, "probe");
assert.equal(calls[1].workspace, "none");
await assert.rejects(tools[0].run(null), /объектом/);
await assert.rejects(tools[0].run({ value: "x".repeat(40000) }), /большие/);

const writePolicy = parse({ ...policy, workspace: "read-write", tools: { probe: { approval: true } } });
const writeTools = await connectServer(writePolicy, backend);
assert.equal(calls.at(-1)!.workspace, "read-only", "Discovery не получает право записи");
const before = calls.length;
setApprovalHandler(async () => false);
await assert.rejects(writeTools[0].run({ approved: true }), /не подтверждено/);
assert.equal(calls.length, before);
let confirmation = "";
setApprovalHandler(async ({ action, details }) => { confirmation = action + details; return true; });
await writeTools[0].run({ path: "notes/a" });
assert.equal(calls.at(-1)!.workspace, "read-write");
assert.ok(confirmation.includes("MCP test / probe") && confirmation.includes("notes/a"));
const mutable = { path: "approved" };
setApprovalHandler(async () => { mutable.path = "changed-during-confirmation"; return true; });
await writeTools[0].run(mutable);
assert.deepEqual(calls.at(-1)!.request.arguments, { path: "approved" }, "Исполнение использует точный подтверждённый снимок аргументов");
setApprovalHandler(async () => false);

for (const catalogue of [[], [{ name: "not-allowed", description: "x", inputSchema: { type: "object" } }],
  [{ name: "probe", description: "x", inputSchema: { type: "string" } }]]) {
  await assert.rejects(connectServer(parse(policy), { ...backend, mcp: async () => catalogue }), SandboxFatalError);
}
await assert.rejects(connectAllMcp(() => {}, { ...backend, assertReady: async () => { throw new Error("No VM"); } }, [parse(policy)]), SandboxFatalError);
await assert.rejects(tools[0].run({}), SandboxFatalError);
stopAllMcp();

const noFiles = containerArgs("mcp", image, 30, { adapter: "mcp", workspace: "none" });
assert.ok(!noFiles.includes("--mount"));
assert.ok(noFiles.includes("--network=none") && noFiles.includes("--read-only"));
const readOnly = containerArgs("mcp", image, 30, { adapter: "mcp", workspace: "read-only" });
assert.ok(readOnly.some((arg) => arg.endsWith(",readonly")));
for (const name of ["time", "everything", "probe"] as const) {
  const files = mcpBuildFiles(name);
  assert.ok(![...files.keys()].some((file) => /(^|\/)(\.env|gateway\.env|node_modules|\.venv|\.git|\.aws)(\/|$)/.test(file)));
  const archive = packTar(files);
  let count = 0;
  for (let offset = 0; offset < archive.length - 1024;) {
    const header = archive.subarray(offset, offset + 512);
    const file = header.subarray(0, 100).toString().split("\0")[0];
    const size = parseInt(header.subarray(124, 136).toString(), 8);
    assert.ok(files.has(file));
    assert.ok(archive.subarray(offset + 512, offset + 512 + size).equals(files.get(file)!));
    offset += 512 + Math.ceil(size / 512) * 512;
    count++;
  }
  assert.equal(count, files.size);
}
console.log("✓ MCP: строгая политика, разрешения, подтверждения, ID образа и контекст без секретов");
