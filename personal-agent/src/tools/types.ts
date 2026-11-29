// Общие вещи для всех инструментов.

// Как выглядит любой инструмент
export type Tool = {
  name: string;                          // имя, по которому модель его вызывает
  description: string;                   // объяснение для модели, что он делает
  parameters: object;                    // какие данные модель должна передать
  run: (args: any) => Promise<string>;   // что делаем на самом деле
  ensureReady?: () => Promise<unknown>; // наличие закреплённого образа до обращения к модели
};

// Только логический путь контейнера. openat/dir_fd + O_NOFOLLOW в адаптере
// проверяет фактический доступ. Файловых операций на хосте здесь нет.
export const safePath = (path: string): string => {
  if (typeof path !== "string" || path.includes("\0") || path.includes("\\")) throw new Error("Некорректный путь");
  const relative = path === "/workspace" ? "." : path.startsWith("/workspace/") ? path.slice(11) : path;
  if (relative.startsWith("/") || relative.split("/").includes("..")) {
    throw new Error("Нельзя выходить за пределы рабочей папки: " + path);
  }
  return relative;
};

// Если текст слишком длинный — оставляем начало и конец, середину выкидываем.
// Иначе огромный вывод забьёт память модели.
export const shorten = (text: string, maxLength = 20000): string => {
  if (text.length <= maxLength) return text;
  const half = maxLength / 2;
  return text.slice(0, half) + "\n\n...[часть текста пропущена]...\n\n" + text.slice(-half);
};
