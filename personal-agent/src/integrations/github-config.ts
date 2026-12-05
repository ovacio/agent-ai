import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readLocalJson } from "./calendar-config.ts";
import { record } from "./calendar.ts";
import { githubClientId } from "./github.ts";
import { GithubAuth, GithubSessionFile } from "./github-auth.ts";
import { Github } from "./github-connector.ts";
import { GithubHttp } from "./github-http.ts";
import { IntegrationGateway } from "./gateway.ts";

export function loadGithubConfig(root = process.cwd()): { clientId: string } | undefined {
  const path = join(root, "github.json");
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
  const data = readLocalJson(path);
  if (!record(data) || Object.keys(data).length !== 2 || data.provider !== "github-app") throw new Error("GitHub: github.json должен содержать provider=github-app и clientId.");
  return { clientId: githubClientId(data.clientId) };
}
export function loadGithub(root = process.cwd()): IntegrationGateway | undefined {
  const config = loadGithubConfig(root);
  if (!config) return undefined;
  const file = new GithubSessionFile(root, config.clientId), session = file.read();
  if (!session) return undefined;
  const http = new GithubHttp();
  return new IntegrationGateway({ github: new Github(new GithubAuth(session, http, (next) => file.save(next)), http) });
}
