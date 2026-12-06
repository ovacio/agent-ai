// Инструменты: умный дом Яндекса (устройства и сценарии «Дома с Алисой»).
// Документация: https://yandex.ru/dev/dialogs/smart-home/doc/ru/concepts/platform-protocol

import type { Tool } from "./types.ts";

const API = process.env.YANDEX_IOT_URL || "https://api.iot.yandex.net/v1.0";
const TOKEN = process.env.YANDEX_IOT_TOKEN || "";

// Общая функция для всех запросов к API умного дома
const iotRequest = async (method: string, path: string, body?: object) => {
  if (!TOKEN) throw new Error("Нет токена: добавьте YANDEX_IOT_TOKEN в .env");

  const response = await fetch(API + path, {
    method: method,
    headers: {
      "Authorization": "Bearer " + TOKEN,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const data = await response.json();

  // При ошибке Яндекс присылает status: "error" и message с причиной
  if (!response.ok || data.status !== "ok") {
    throw new Error("Умный дом ответил ошибкой: " + (data.message || response.status));
  }

  return data;
};

// ---------- Что есть в доме ----------
export const smartHomeInfoTool: Tool = {
  name: "smart_home_info",
  description:
    "Показать устройства и сценарии умного дома Яндекса (Дом с Алисой): их id, названия, комнаты и состояние. " +
    "Вызывай перед управлением устройством или сценарием, чтобы узнать нужный id.",
  parameters: { type: "object", properties: {} },

  run: async () => {
    const data = await iotRequest("GET", "/user/info");

    // Названия комнат по их id — чтобы писать «Спальня», а не непонятный id
    const roomNames: Record<string, string> = {};
    for (const room of data.rooms || []) roomNames[room.id] = room.name;

    const devices = (data.devices || []).map((device: any) => {
      const onOff = (device.capabilities || []).find((c: any) => c.type === "devices.capabilities.on_off");
      const state = onOff?.state ? (onOff.state.value ? "включено" : "выключено") : "нет вкл/выкл";
      const room = roomNames[device.room] || "без комнаты";
      return "- " + device.name + " (" + room + ", " + state + "), id: " + device.id;
    });

    const scenarios = (data.scenarios || []).map(
      (scenario: any) => "- " + scenario.name + ", id: " + scenario.id,
    );

    return (
      "Устройства:\n" + (devices.join("\n") || "нет") +
      "\n\nСценарии:\n" + (scenarios.join("\n") || "нет")
    );
  },
};

// ---------- Включить / выключить устройство ----------
export const smartHomeDeviceTool: Tool = {
  name: "smart_home_device",
  description: "Включить или выключить устройство умного дома Яндекса (лампу, розетку и т.п.) по его id.",
  parameters: {
    type: "object",
    properties: {
      device_id: { type: "string", description: "id устройства из smart_home_info" },
      on: { type: "boolean", description: "true — включить, false — выключить" },
    },
    required: ["device_id", "on"],
  },

  run: async ({ device_id, on }) => {
    const data = await iotRequest("POST", "/devices/actions", {
      devices: [
        {
          id: device_id,
          actions: [{ type: "devices.capabilities.on_off", state: { instance: "on", value: on } }],
        },
      ],
    });

    // Яндекс сообщает результат для каждого действия отдельно
    const result = data.devices?.[0]?.capabilities?.[0]?.state?.action_result;
    if (result && result.status !== "DONE") {
      throw new Error("Устройство не выполнило команду: " + (result.error_message || result.error_code));
    }

    return on ? "Устройство включено" : "Устройство выключено";
  },
};

// ---------- Запустить сценарий ----------
export const smartHomeScenarioTool: Tool = {
  name: "smart_home_scenario",
  description:
    "Запустить сценарий умного дома Яндекса по его id (например, чтобы Алиса на колонке что-то сказала или включила музыку).",
  parameters: {
    type: "object",
    properties: {
      scenario_id: { type: "string", description: "id сценария из smart_home_info" },
    },
    required: ["scenario_id"],
  },

  run: async ({ scenario_id }) => {
    await iotRequest("POST", "/scenarios/" + scenario_id + "/actions");
    return "Сценарий запущен";
  },
};