import { createServiceClient } from "./service-client.ts";

try {
  const client = createServiceClient();
  await client.stop();
  let stopped = false;
  for (let attempt = 0; attempt < 90; attempt++) {
    await Bun.sleep(1000);
    try { await client.health(); }
    catch { stopped = true; break; }
  }
  if (!stopped) throw new Error("Общий процесс ещё завершает задачу. Дождитесь остановки перед повторным запуском.");
  console.log("Общий процесс остановлен. Очередь и память сохранены.");
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
