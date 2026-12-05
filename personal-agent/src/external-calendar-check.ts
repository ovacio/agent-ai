// Проверка публичного расписания без модели, ключей и OAuth.
import { loadExternalCalendar } from "./integrations/external-calendar-config.ts";

try {
  const gateway = loadExternalCalendar();
  if (!gateway) throw new Error("Нет external-calendar.json. См. notes/tsu-intime-guide.md.");
  const args = process.argv.slice(2);
  if (args[0] === "find" && (args.length === 3 || args.length === 4)) {
    console.log(JSON.stringify(await gateway.findExternalCalendar({ kind: args[1], query: args[2], ...(args[3] ? { scopeId: args[3] } : {}) }), null, 2));
  } else {
  if (args.length !== 2 && args.length !== 4) throw new Error("Использование: external-calendar:check YYYY-MM-DD YYYY-MM-DD [group|professor|audience UUID] или find group|professor|audience|faculty|building 'запрос' [scopeId]");
  const result = await gateway.listExternalCalendarEvents({ dateFrom: args[0], dateTo: args[1], ...(args.length === 4 ? { kind: args[2], id: args[3] } : {}) });
  console.log(`ТГУ inTime · ${result.subject.kind}: ${result.subject.name} · ${result.dateFrom} — ${result.dateTo} · ${result.timeZone}`);
  if (!result.events.length) console.log("На выбранные даты в inTime нет занятий.");
  for (const event of result.events) {
    console.log(`${event.start.slice(0, 10)} ${event.start.slice(11, 16)}–${event.end.slice(11, 16)} · пара ${event.lessonNumber} · ${event.title} (${event.lessonType})`);
    console.log("  " + event.groups.map((g) => g.name).join(", ") + (event.professor ? " · " + event.professor : "") + (event.location ? " · " + event.location : ""));
  }
  if (result.truncated) console.log("Вывод ограничен. Уменьшите период.");
  console.log(result.notice + "\nИсточник: " + result.sourceUrl + "\nПроверено: " + result.fetchedAt);
  }
} catch (error) { console.error((error as Error).message); process.exitCode = 1; }
