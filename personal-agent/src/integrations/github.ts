import { calendarTimestamp, record } from "./calendar.ts";

export const githubClientId = (value: unknown): string => {
  if (typeof value !== "string" || !/^Iv[A-Za-z0-9.]{8,100}$/.test(value)) throw new Error("GitHub: нужен Client ID GitHub App (начинается с Iv), не OAuth App и не App ID.");
  return value;
};
export const githubNumber = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error("GitHub: нужен положительный целый идентификатор.");
  return value as number;
};
export const githubRepo = (value: unknown): string => {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(value) || [".", ".."].includes(value.split("/")[1])) throw new Error("GitHub: repository должен иметь вид owner/repo, без URL или пути к файлу.");
  return value.toLowerCase();
};
export const githubSha = (value: unknown): string => {
  if (typeof value !== "string" || !/^[a-f0-9]{40}$/i.test(value)) throw new Error("GitHub: нужен полный SHA коммита (40 hex-символов) из результата чтения.");
  return value.toLowerCase();
};
export const githubRef = (value: unknown): string => {
  if (typeof value !== "string" || !value || value.length > 255 || /[\s\u0000-\u0020\u007f-\u009f\u202a-\u202e\u2066-\u2069~^:?*\[\\%]/.test(value) ||
      value === "@" || value.includes("@{") || value.includes("..") || value.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock"))) throw new Error("GitHub: некорректное имя ветки/ref. Используйте имя из списка веток или SHA, без URL.");
  return value;
};
export type GithubOperation = "list_installations" | "list_repositories" | "get_repository" | "list_issues" | "get_issue" | "list_pull_requests" | "get_pull_request" | "list_branches" | "get_branch" | "list_commits" | "get_commit";
export type GithubArgs = Readonly<{ installationId?: number; repository?: string; number?: number; state?: "open" | "closed" | "all"; page?: number; branch?: string; ref?: string; sha?: string; since?: string; until?: string }>;
export interface GithubConnector { execute(operation: GithubOperation, args: GithubArgs): Promise<object> }
export function parseGithubArgs(operation: GithubOperation, input: unknown): GithubArgs {
  const required = operation === "list_installations" ? [] : operation === "list_repositories" ? ["installationId"] : ["installationId", "repository", ...(operation === "get_issue" || operation === "get_pull_request" ? ["number"] : operation === "get_branch" ? ["branch"] : operation === "get_commit" ? ["sha"] : [])];
  const list = operation.startsWith("list_");
  const allowed = [...required, ...(list ? ["page"] : []), ...(operation === "list_issues" || operation === "list_pull_requests" ? ["state"] : []), ...(operation === "list_commits" ? ["ref", "since", "until"] : [])];
  if (!["list_installations", "list_repositories", "get_repository", "list_issues", "get_issue", "list_pull_requests", "get_pull_request", "list_branches", "get_branch", "list_commits", "get_commit"].includes(operation) ||
      !record(input) || !required.every((key) => Object.hasOwn(input, key)) || !Object.keys(input).every((key) => allowed.includes(key))) throw new Error("GitHub: операция или аргументы не разрешены. URL, токены, approved и запись не поддерживаются.");
  if (input.state !== undefined && !["open", "closed", "all"].includes(input.state as string)) throw new Error("GitHub: state должен быть open, closed или all.");
  const page = Object.hasOwn(input, "page") ? githubNumber(input.page) : undefined;
  if (page && page > 100) throw new Error("GitHub: page не больше 100; сузьте запрос.");
  const since = Object.hasOwn(input, "since") ? calendarTimestamp(input.since) : undefined;
  const until = Object.hasOwn(input, "until") ? calendarTimestamp(input.until) : undefined;
  if (since && until && Date.parse(since) > Date.parse(until)) throw new Error("GitHub: until должен быть не раньше since.");
  return Object.freeze({ ...(input.installationId !== undefined ? { installationId: githubNumber(input.installationId) } : {}),
    ...(input.repository !== undefined ? { repository: githubRepo(input.repository) } : {}), ...(input.number !== undefined ? { number: githubNumber(input.number) } : {}),
    ...(input.state !== undefined ? { state: input.state as "open" | "closed" | "all" } : {}), ...(page ? { page } : {}),
    ...(Object.hasOwn(input, "branch") ? { branch: githubRef(input.branch) } : {}), ...(Object.hasOwn(input, "ref") ? { ref: githubRef(input.ref) } : {}),
    ...(Object.hasOwn(input, "sha") ? { sha: githubSha(input.sha) } : {}), ...(since ? { since } : {}), ...(until ? { until } : {}) });
}
