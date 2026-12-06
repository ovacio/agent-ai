import { config } from "../config.ts";
import { shorten, type Tool } from "./types.ts";

const searXNGUrl = config.searXNG;
// Ссылки из последнего поиска — чтобы подставить их вместо [sources=[...]]
export let lastSources: string[] = [];

export const replaceSources = (answer: string): string =>
  answer.replace(/\s*\[sources=\[([\d,\s]+)\]\]/g, (_, numbers: string) => {
    const links = numbers
      .split(",")
      .map((n) => lastSources[Number(n) - 1])
      .filter(Boolean);
    return links.length ? "\n\nИсточники:\n" + links.map((link) => "- " + link).join("\n") : "";
  });

export const webSearchTool: Tool = {
  name: "web_search",
  description:
    "Найти информацию в интернете. Возвращает заголовок, ссылку и фрагмент текста для нескольких страниц. " +
    "Используй для новостей, свежих фактов и всего, чего ты не знаешь. В ответе пользователю указывай источники ссылками (url), а не номерами.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Поисковый запрос" },
    },
    required: ["query"],
  },

  run: async ({ query }) => {
    // Адрес запроса. encodeURIComponent нужен, чтобы пробелы и русские буквы не сломали адрес.
    const url =
      searXNGUrl +
      "/search?q=" +
      encodeURIComponent(query) +
      "&format=json&language=ru";

    try {
      const response = await fetch(url);

      // SearXNG ответил ошибкой (например, 403 — не включён формат json)
      if (!response.ok) {
        throw new Error("SearXNG ответил " + response.status);
      }

      // В ответе есть массив results; если его нет — берём пустой
      const { results = [] } = await response.json();

      if (!results.length) {
        return "Ничего не найдено";
      }

      lastSources = results.slice(0, 5).map((result: any) => result.url);

      // Первые 5 результатов: номер и заголовок, ссылка, фрагмент текста
      const text = results
        .slice(0, 5)
        .map(
          (result: any, i: number) =>
            i +
            1 +
            ". " +
            result.title +
            "\n" +
            result.url +
            "\n" +
            (result.content || ""),
        )
        .join("\n\n");

      return shorten(text);
    } catch (error) {
      return (
        "Поиск не сработал: " +
        (error as Error).message +
        ". Проверьте, что SearXNG запущен в Docker."
      );
    }
  },
};
