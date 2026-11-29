import type { Tool } from "./types.ts";
import { sandbox, type McpRequest, type WorkspaceAccess } from "../sandbox/index.ts";
import { loadMcpPolicies, parseMcpPolicies, type McpPolicy } from "../sandbox/mcp-policy.ts";
import { requireApproval, SandboxFatalError } from "../security.ts";
import type { BrokerGrant, IntegrationGateway } from "../integrations/gateway.ts";

type Backend = {
  assertReady: (image?: string) => Promise<string>;
  mcp: (image: string, request: McpRequest, workspace?: WorkspaceAccess, broker?: BrokerGrant) => Promise<unknown>;
};
const connections = new Set<{ closed: boolean }>();

// Команда из конфигурации всегда выполняется ВНУТРИ контейнера. Старого
// запуска command/args на хосте, автопоиска и автоустановки больше нет.
export const connectServer = async (input: McpPolicy, backend: Backend = sandbox, integrations?: IntegrationGateway): Promise<Tool[]> => {
  const policy = parseMcpPolicies({ servers: [input] })[0];
  if (Object.values(policy.tools).some((tool) => tool.broker) && !integrations) throw new SandboxFatalError("MCP: доверенный коннектор не настроен");
  const image = await backend.assertReady(policy.image);
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new SandboxFatalError("MCP: образ не имеет неизменяемого ID");
  const base = { command: policy.command, allowedTools: Object.keys(policy.tools) };
  // Discovery никогда не получает write mount, даже для сервера с правом записи.
  const descriptions = await backend.mcp(image, { ...base, action: "list" }, policy.workspace === "none" ? "none" : "read-only");
  if (!Array.isArray(descriptions) || descriptions.length !== base.allowedTools.length) throw new SandboxFatalError("MCP: некорректный каталог инструментов");
  const names = new Set<string>();
  const connection = { closed: false };
  const ensureReady = async () => {
    if (connection.closed) throw new SandboxFatalError("MCP: соединение закрыто");
    await backend.assertReady(image);
  };
  const result = descriptions.map((tool: any): Tool => {
    if (!tool || typeof tool.name !== "string" || !Object.hasOwn(policy.tools, tool.name) || names.has(tool.name) ||
        typeof tool.description !== "string" || tool.description.length > 4096 ||
        !tool.inputSchema || tool.inputSchema.type !== "object" || JSON.stringify(tool.inputSchema).length > 16384) {
      throw new SandboxFatalError("MCP: каталог нарушает список разрешений");
    }
    names.add(tool.name);
    const name = tool.name as string;
    return {
      name: policy.name + "__" + name,
      description: tool.description || "MCP: " + name,
      parameters: tool.inputSchema,
      ensureReady,
      run: async (args) => {
        if (connection.closed) throw new SandboxFatalError("MCP: соединение закрыто");
        if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Аргументы MCP должны быть объектом");
        const serialized = JSON.stringify(args);
        if (Buffer.byteLength(serialized) > 32768) throw new Error("Слишком большие аргументы MCP");
        const argumentsSnapshot = JSON.parse(serialized);
        const brokerOperation = policy.tools[name].broker;
        const broker = brokerOperation ? integrations!.grant(brokerOperation, argumentsSnapshot) : undefined;
        if (policy.tools[name].approval) {
          await requireApproval("MCP " + policy.name + " / " + name, { arguments: argumentsSnapshot, ...(brokerOperation ? { broker: brokerOperation } : {}) });
        }
        // По одному контейнеру/сеансу на вызов; образ зафиксирован при discovery.
        const text = await backend.mcp(image, { ...base, action: "call", tool: name, arguments: argumentsSnapshot }, policy.workspace, broker);
        if (typeof text !== "string") throw new SandboxFatalError("MCP: некорректный результат инструмента");
        return text;
      },
    };
  });
  connections.add(connection);
  return result;
};

export const connectAllMcp = async (log = (text: string) => console.log(text), backend: Backend = sandbox,
  policies: readonly McpPolicy[] = loadMcpPolicies(), integrations?: IntegrationGateway): Promise<Tool[]> => {
  const tools: Tool[] = [];
  try {
    for (const policy of parseMcpPolicies({ servers: policies })) {
      const connected = await connectServer(policy, backend, integrations);
      tools.push(...connected);
      log("MCP: " + policy.name + " — песочница, без сети, " + connected.length + " инстр.");
    }
    return tools;
  } catch (error) {
    stopAllMcp();
    if (error instanceof SandboxFatalError) throw error;
    throw new SandboxFatalError("MCP недоступен. Подготовьте образы командой bun run sandbox:prepare-mcp. Исполнение остановлено.");
  }
};

export const stopAllMcp = () => {
  for (const connection of connections) connection.closed = true;
  connections.clear();
};
