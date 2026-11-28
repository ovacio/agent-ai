// Подтверждение приходит только из интерфейса человека, никогда из аргументов модели.
export class SandboxFatalError extends Error {
  override name = "SandboxFatalError";
}

export type Approval = { action: string; details: string };
type ApprovalHandler = (request: Approval) => Promise<boolean>;
let handler: ApprovalHandler = async () => false;

export function setApprovalHandler(next: ApprovalHandler) {
  handler = next;
}

export async function requireApproval(action: string, args: object) {
  const details = JSON.stringify(args);
  if (details.length > 16_000) throw new Error("Слишком большой запрос для подтверждения.");
  if (await handler({ action, details }) !== true) {
    throw new Error("Действие не подтверждено пользователем: " + action);
  }
}
