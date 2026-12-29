import type { PaseoAgentHandle, PaseoAgentListResult, PaseoApi } from "@getpaseo/client";
import { z } from "zod";

export type ArchiveScope = "self" | "tree";

export interface ArchiveProgress {
  detached: number;
  archived: number;
}

export interface ArchivedTask {
  id: string;
  handle: PaseoAgentHandle;
  archivedAt: string;
}

const archiveReceipt = z.object({ archivedAt: z.string().datetime({ offset: true }), error: z.null().optional() });

export const ARCHIVE_BOARD_CHANGED = new Error("Archive board changed.");

/** Bound every await within this deadline. A late answer must never start another write. */
export function archiveDeadline(current: () => boolean, timeoutMessage: string, ms = 30_000, perCallMs = ms) {
  const end = Date.now() + ms;
  return async <T>(send: () => Promise<T>): Promise<T> => {
    if (!current()) throw ARCHIVE_BOARD_CHANGED;
    const start = Date.now();
    const remaining = Math.min(end - start, perCallMs);
    if (remaining <= 0) throw new Error(timeoutMessage);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const request = send();
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), remaining);
      });
      const result = await Promise.race([request, timeout]);
      // Browser confirm can block the event loop, including the timer above.
      if (Date.now() >= start + remaining) throw new Error(timeoutMessage);
      return result;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Never infer an empty workspace (or a complete tree) from a truncated directory. */
export async function activeAgents(paseo: PaseoApi, read: ReturnType<typeof archiveDeadline>, membership: boolean) {
  const entries: PaseoAgentListResult["entries"] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let total: number | undefined;
  let cursor: string | undefined;
  const incomplete = new Error("Agent list returned an incomplete page.");
  do {
    const page = await read(() => paseo.agents.list({
      filter: membership ? { includeBackground: true, includeInternal: true, includeArchived: false } : { includeBackground: true },
      sort: [{ key: "created_at", direction: "asc" }],
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    }));
    if (!Array.isArray(page?.entries) || page.entries.length > 200 || typeof page.pageInfo?.hasMore !== "boolean") throw incomplete;
    if ("error" in page && page.error != null) throw incomplete;
    if (cursor && !page.entries.length) throw incomplete;
    if (membership && page.pageInfo.prevCursor !== (cursor ?? null)) throw incomplete;
    for (const { agent } of page.entries) {
      if (typeof agent?.id !== "string" || !agent.id.trim() || ids.has(agent.id) || agent.archivedAt != null) throw incomplete;
      ids.add(agent.id);
    }
    entries.push(...page.entries);
    const { hasMore, nextCursor } = page.pageInfo;
    // totalCount is present on newer hosts but not on the pinned SDK.
    const totalCount = "totalCount" in page.pageInfo ? page.pageInfo.totalCount : undefined;
    if (totalCount !== undefined) {
      if (typeof totalCount !== "number" || !Number.isSafeInteger(totalCount) || (total !== undefined && total !== totalCount)) throw incomplete;
      total = totalCount;
    }
    if (!hasMore) {
      if (nextCursor !== null || (total !== undefined && entries.length !== total)) throw incomplete;
      return entries;
    }
    if (!page.entries.length || typeof nextCursor !== "string" || !nextCursor.trim() || cursors.has(nextCursor) || cursors.size >= 200) throw incomplete;
    cursors.add(nextCursor);
    cursor = nextCursor;
  } while (true);
}

/** A plain archive needs no tree read. For self/tree read every page before the first change. */
export async function archiveScope(
  paseo: PaseoApi, parentId: string, scope: ArchiveScope | undefined, progress: ArchiveProgress,
  current = () => true, timeoutMessage = "The archive request did not answer.",
): Promise<ArchivedTask[]> {
  // A slow sibling must not consume the next detach or archive's timeout.
  const write = <T>(send: () => Promise<T>) => archiveDeadline(current, timeoutMessage, scope ? 30_000 : 15_000)(send);
  const archive = async (id: string) => {
    const handle = paseo.agents.ref(id);
    const result = await write(() => handle.archive());
    const { archivedAt } = archiveReceipt.parse(result);
    progress.archived += 1;
    return { id, handle, archivedAt };
  };
  if (!scope) return [await archive(parentId)];
  const children = new Map<string, string[]>();
  // Bound both the whole scan and individual pages, before any mutation.
  const read = archiveDeadline(current, timeoutMessage, 60_000, 30_000);
  for (const { agent } of await activeAgents(paseo, read, false)) {
    const parent = agent.labels?.["paseo.parent-agent-id"];
    if (!parent) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(agent.id);
    children.set(parent, siblings);
  }

  if (scope === "self") {
    for (const child of children.get(parentId) ?? []) {
      await write(() => paseo.agents.ref(child).detach());
      progress.detached += 1;
    }
    return [await archive(parentId)];
  }

  const targets: string[] = [];
  const visited = new Set([parentId]);
  const visit = (id: string) => {
    for (const child of children.get(id) ?? []) {
      if (visited.has(child)) continue;
      visited.add(child);
      visit(child);
    }
    targets.push(id);
  };
  visit(parentId);
  const archived: ArchivedTask[] = [];
  for (const id of targets) archived.push(await archive(id));
  return archived;
}
