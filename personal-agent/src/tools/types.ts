// Общие вещи для всех инструментов.

import { resolve } from "node:path";
import { config } from "../config.ts";

// Как выглядит любой инструмент
export type Tool = {
  name: string;                          // имя, по которому модель его вызывает
  description: string;                   // объяснение для модели, что он делает
  parameters: object;                    // какие данные модель должна передать
  run: (args: any) => Promise<string>;   // что делаем на самом деле
};

// Превращаем путь в полный и проверяем, что он внутри рабочей папки.
// Так агент не сможет залезть, например, в C:\Windows.
export const safePath = (path: string): string => {
  const fullPath = resolve(config.workspace, path);
  if (!fullPath.startsWith(config.workspace)) {
    throw new Error("Нельзя выходить за пределы рабочей папки: " + path);
  }
  return fullPath;
};

// Если текст слишком длинный — оставляем начало и конец, середину выкидываем.
// Иначе огромный вывод забьёт память модели.
export const shorten = (text: string, maxLength = 20000): string => {
  if (text.length <= maxLength) return text;
  const half = maxLength / 2;
  return text.slice(0, half) + "\n\n...[часть текста пропущена]...\n\n" + text.slice(-half);
};
