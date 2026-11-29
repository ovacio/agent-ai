import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { SandboxFatalError } from "../security.ts";
import type { WorkspaceAccess } from "./index.ts";
import { BROKER_OPERATION, type BrokerOperation } from "../integrations/gateway.ts";

export type McpPolicy = Readonly<{
  name: string; image: string; command: readonly string[]; workspace: WorkspaceAccess;
  tools: Readonly<Record<string, Readonly<{ approval: boolean; broker?: BrokerOperation }>>>;
}>;
const object = (value: any) => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value: object, expected: string[]) => Object.keys(value).every((key) => expected.includes(key));
const fail = (): never => { throw new SandboxFatalError("Некорректная политика MCP. Разрешены только заранее подготовленные stdio-образы без env и URL."); };

export function parseMcpPolicies(value: unknown): readonly McpPolicy[] {
  const data = value as any;
  if (!object(data) || !keys(data, ["servers"]) || !Array.isArray(data.servers) || data.servers.length > 8) fail();
  const names = new Set<string>();
  return Object.freeze(data.servers.map((s: any): McpPolicy => {
    if (!object(s) || !keys(s, ["name", "image", "command", "workspace", "tools"]) ||
        typeof s.name !== "string" || !/^[a-z][a-z0-9_-]{0,23}$/.test(s.name) || names.has(s.name) ||
        typeof s.image !== "string" || s.image.length > 200 ||
        !/^(?:sha256:[a-f0-9]{64}|[a-z0-9][a-z0-9._/-]*(?::[a-zA-Z0-9._-]+|@sha256:[a-f0-9]{64}))$/.test(s.image) ||
        !Array.isArray(s.command) || !s.command.length || s.command.length > 16 ||
        !s.command.every((v: any) => typeof v === "string" && v.length > 0 && Buffer.byteLength(v) <= 1024 && !v.includes("\0")) ||
        !s.command[0].startsWith("/") || !["none", "read-only", "read-write"].includes(s.workspace) ||
        !object(s.tools) || !Object.keys(s.tools).length || Object.keys(s.tools).length > 32) fail();
    const tools: Record<string, Readonly<{ approval: boolean; broker?: BrokerOperation }>> = Object.create(null);
    for (const [name, options] of Object.entries(s.tools) as [string, any][]) {
      if (!/^[a-zA-Z0-9_.-]{1,40}$/.test(name) || s.name.length + name.length + 2 > 64 ||
          !object(options) || !keys(options, ["approval", "broker"]) || typeof options.approval !== "boolean" ||
          (Object.hasOwn(options, "broker") && options.broker !== BROKER_OPERATION) ||
          (s.workspace === "read-write" && options.approval !== true)) fail();
      tools[name] = Object.freeze({ approval: options.approval, ...(options.broker ? { broker: options.broker } : {}) });
    }
    names.add(s.name);
    return Object.freeze({ name: s.name, image: s.image, command: Object.freeze([...s.command]), workspace: s.workspace, tools: Object.freeze(tools) });
  }));
}

export function loadMcpPolicies(): readonly McpPolicy[] {
  let fd: number | undefined;
  try {
    fd = openSync(new URL("../../mcp.sandbox.json", import.meta.url), constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) fail();
    return parseMcpPolicies(JSON.parse(readFileSync(fd, "utf8")));
  } catch { return fail(); }
  finally { if (fd !== undefined) closeSync(fd); }
}
