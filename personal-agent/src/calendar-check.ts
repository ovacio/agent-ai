import { loadPersonalCalendar } from "./integrations/calendar-config.ts";
try {
  const gateway = loadPersonalCalendar();
  if (!gateway) throw new Error("Календарь не подключён. См. notes/google-calendar-guide.md.");
  const start = new Date(), end = new Date(start.getTime() + 7 * 86400000);
  const iso = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");
  const result = await gateway.listCalendarEvents({ start: iso(start), end: iso(end) });
  console.log("✓ Чтение Google Calendar работает. События на ближайшие 7 дней; часовой пояс: " + result.timeZone);

  console.log(JSON.stringify(result, null, 2));
} catch (error) { console.error((error as Error).message); process.exitCode = 1; }
