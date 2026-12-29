import type { TasksSettings } from "../../shared/tasks-settings";
import type { TaskHost, TaskLocation } from "./model";

type Settings = TasksSettings["linear"];
export interface WorkspaceIssue {
  id: string;
  organization: string;
}

const slug = /^[a-z0-9][a-z0-9-]*$/i;
const team = /^[a-z][a-z0-9]{0,9}$/i;

/** Slugs only. Never interpret a URL, a workspace name or a project as a host setting. */
export function normalizeLinearSettings(settings: Settings): Settings | null {
  const organization = settings.organization.trim();
  const keys = settings.teamKeys.split(/[\s,]+/).filter(Boolean);
  if ((organization && !slug.test(organization)) || keys.some((key) => !team.test(key))) return null;
  return { organization: organization.toLowerCase(), teamKeys: [...new Set(keys.map((key) => key.toUpperCase()))].join(", ") };
}

/** Match the raw path before URL parsing can remove dot segments, escapes or credentials. */
const issueUrl = /^https:\/\/linear\.app\/([a-z0-9][a-z0-9-]*)\/issue\/([a-z][a-z0-9]{0,9}-[1-9]\d*)(?:\/([^/?#\s\\]+))?\/?(?:[?#][^\s\\]*)?$/i;

function validTitle(segment: string): boolean {
  try {
    const title = decodeURIComponent(segment);
    return title !== "." && title !== ".." && !/[/\\%?#\p{Cc}]/u.test(title);
  } catch {
    return false;
  }
}

export function workspaceLinearIssues(issues: unknown): WorkspaceIssue[] | undefined {
  if (!Array.isArray(issues)) return;
  const result: WorkspaceIssue[] = [];
  for (const issue of issues) {
    const url = typeof issue === "string" ? issue : issue?.url;
    if (typeof url !== "string") continue;
    const match = issueUrl.exec(url);
    if (!match || (match[3] && !validTitle(match[3]))) continue;
    result.push({ organization: match[1]!.toLowerCase(), id: match[2]!.toUpperCase() });
  }
  return result.length ? result : undefined;
}

export function linearConfig(hostId: string, settings: Settings) {
  const organization = settings.organization.trim();
  return {
    hostId,
    organization: slug.test(organization) ? organization.toLowerCase() : null,
    teams: new Set(settings.teamKeys.toUpperCase().split(/[\s,]+/).filter(Boolean)),
  };
}

type Source = Pick<TaskLocation, "branch" | "linearIssues"> & { pullRequest?: { title: string } | null };
// Without a team allowlist only the start of a branch segment counts: not "fix-utf-8".
const branchId = /(?:^|\/)([a-z][a-z0-9]{0,9})-([1-9]\d*)(?=$|[/_.-])/gi;
const filteredBranchId = /(?:^|[/_.-])([a-z][a-z0-9]{0,9})-([1-9]\d*)(?=$|[/_.-])/gi;
const titleId = /(?:^|[^a-zA-Z0-9-])([A-Z][A-Z0-9]{0,9})-([1-9]\d*)(?![a-zA-Z0-9])/g;

export function linearBadge(source: Source, host?: Pick<TaskHost, "id" | "local">, config?: ReturnType<typeof linearConfig>) {
  const own = config?.hostId && (!host || (host.local && host.id === config.hostId)) ? config : undefined;
  const teams = own?.teams;
  const accepts = (key: string) => !teams?.size || teams.has(key);
  // Even a fully filtered list rules out constructing links from the host slug.
  const explicit = source.linearIssues?.length ? new Map<string, string | null>() : null;
  if (explicit) {
    for (const { id, organization } of source.linearIssues!) {
      if (!accepts(id.split("-")[0]!)) continue;
      const previous = explicit.get(id);
      const conflict = (previous !== undefined && previous !== organization)
        || (own?.organization && own.organization !== organization);
      explicit.set(id, conflict ? null : organization);
    }
  }
  const link = (id: string, organization: string) => ({ id, url: `https://linear.app/${organization}/issue/${id}` });
  let fallback: string | undefined;
  const find = (text: string | null | undefined, pattern: RegExp) => {
    if (!text) return;
    for (const match of text.matchAll(pattern)) {
      const key = match[1]!.toUpperCase();
      if (!accepts(key)) continue;
      const id = `${key}-${match[2]}`;
      if (!explicit) return own?.organization ? link(id, own.organization) : { id, url: null };
      const organization = explicit.get(id);
      if (organization) return link(id, organization);
      if (!explicit.size || explicit.has(id)) fallback ??= id;
    }
  };
  const match = find(source.branch, teams?.size ? filteredBranchId : branchId)
    ?? find(source.pullRequest?.title, titleId);
  if (match) return match;
  for (const [id, organization] of explicit ?? []) {
    if (organization) return link(id, organization);
    fallback ??= id;
  }
  return fallback ? { id: fallback, url: null } : null;
}
