import { z } from "zod";
import type { HostDaemon } from "./provider-subagents";
import type { HostDaemonAccess } from "./register";

const noWarnings = z.object({
  error: z.null(),
  results: z.tuple([z.object({ workspaceId: z.string(), error: z.null(), warnings: z.tuple([]) })]),
});
const noAgents = z.object({
  entries: z.tuple([]),
  pageInfo: z.object({
    hasMore: z.literal(false), nextCursor: z.null(), prevCursor: z.null(), totalCount: z.literal(0).optional(),
  }),
  searchTruncated: z.literal(false).optional(),
  error: z.null().optional(),
});

/** The public API can archive but cannot inspect. Never return the daemon's diagnostic details. */
export async function inspectWorkspaceArchive(host: HostDaemonAccess, input: { serverId: string; workspaceId: string }) {
  const blocked = { status: "blocked" } as const;
  let expired = false;
  let daemon: HostDaemon | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const verified = () => {
    const info = daemon?.getLastServerInfoMessage?.();
    return !expired && info?.serverId === input.serverId && info.features?.workspaceArchiveWarnings === true;
  };
  const check = async () => {
    daemon = await host.connect();
    if (!daemon) return blocked;
    try {
      if (!verified() || !daemon.inspectWorkspaceArchive || !daemon.fetchAgentHistory) return blocked;
      const result = noWarnings.safeParse(await daemon.inspectWorkspaceArchive([input.workspaceId]));
      if (!verified() || !result.success || result.data.results[0].workspaceId !== input.workspaceId) return blocked;
      // Unlike agents.list, history includes stored agents whose provider is unavailable.
      // It also defaults to including archived agents, so explicitly exclude them.
      const history = await daemon.fetchAgentHistory({
        filter: { workspaceId: input.workspaceId, includeBackground: true, includeArchived: false },
        page: { limit: 1 },
      });
      return verified() && noAgents.safeParse(history).success ? { status: "clear" } as const : blocked;
    } finally {
      await close();
    }
  };
  // A timeout during connect still closes the late connection. During a hung read,
  // close immediately without waiting for the read (or an unresponsive close).
  const close = async () => {
    const client = daemon;
    daemon = null;
    await client?.close();
  };
  const timeout = new Promise<typeof blocked>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      void close().catch(() => {});
      resolve(blocked);
    }, 15_000);
  });
  try {
    return await Promise.race([check(), timeout]);
  } catch {
    return blocked;
  } finally {
    clearTimeout(timer);
  }
}
