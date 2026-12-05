import type { CliInput } from "../cli-input.ts";

// Ожидание ввода прекращается, если точное согласие уже принято в другом канале.
// Отмена ожидания никогда не отправляет второе решение «нет» вместо ответа Telegram.
export async function confirmSharedApproval(
  input: CliInput, id: string,
  service: { approvals(): Promise<{ id: string }[]>; decide(id: string, accepted: boolean): Promise<unknown> },
): Promise<"local" | "remote"> {
  const controller = new AbortController();
  let remote = false;
  let error: unknown;
  const answer = input.confirm(controller.signal);
  const monitor = (async () => {
    try {
      while (!controller.signal.aborted) {
        const approvals = await service.approvals();
        if (controller.signal.aborted) break;
        if (!approvals.some((approval) => approval.id === id)) {
          remote = true;
          controller.abort();
          break;
        }
        await Bun.sleep(250);
      }
    } catch (failure) { if (!controller.signal.aborted) { error = failure; controller.abort(); } }
  })();
  const accepted = await answer;
  controller.abort();
  await monitor;
  if (error) throw error;
  if (remote) return "remote";
  await service.decide(id, accepted);
  return "local";
}
