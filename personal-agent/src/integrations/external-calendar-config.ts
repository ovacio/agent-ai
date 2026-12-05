import { existsSync } from "node:fs";
import { join } from "node:path";
import { readLocalJson } from "./calendar-config.ts";
import { parseIntimeConfig } from "./external-calendar.ts";
import { IntegrationGateway } from "./gateway.ts";
import { TsuIntime } from "./tsu-intime.ts";
import { FileGroupProfile } from "./tsu-profile.ts";

export function loadExternalCalendar(root = process.cwd()): IntegrationGateway | undefined {
  const path = join(root, "external-calendar.json");
  if (!existsSync(path)) return undefined;
  const config = parseIntimeConfig(readLocalJson(path));
  return new IntegrationGateway({ externalCalendar: new TsuIntime(config, new FileGroupProfile(root)) });
}
