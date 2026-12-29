import type { PaseoApi } from "@getpaseo/client";
import { Alert, Platform } from "react-native";
import { z } from "zod";
import { archiveWorkspaceId } from "../../../shared/tasks-rpc";
import { confirmDialog } from "../../components/confirm-dialog";
import { activeAgents, ARCHIVE_BOARD_CHANGED, archiveDeadline, type ArchivedTask } from "./archive-scope";

type Inspect = (input: { serverId: string; workspaceId: string }) => Promise<{ status: "clear" | "blocked" }>;

// Keep a decision across overlapping agent archives, including a slower sibling's
// lookup that finishes after the first dialog closed. Never cache an empty check.
const groups = new WeakMap<PaseoApi, { pending: number; asked: Set<string> }>();
export function beginArchive(paseo: PaseoApi) {
  const group = groups.get(paseo) ?? { pending: 0, asked: new Set<string>() };
  groups.set(paseo, group);
  group.pending++;
  return {
    asked: group.asked,
    finish() {
      if (--group.pending === 0) groups.delete(paseo);
    },
  };
}

function confirmWorkspace(workspaceId: string, zh: boolean): Promise<boolean> {
  const title = zh ? `归档工作区 ${workspaceId}？` : `Archive workspace ${workspaceId}?`;
  const message = zh
    ? "已归档最后一个可见任务。隐藏的代理、辅助代理及归档期间新加入的代理可能会被停止并归档。终端将关闭，工作树和文件可能会被删除。"
    : "The last visible agent was archived. Hidden agents, helpers and agents arriving during archive may be stopped and archived. Terminals will close. The worktree and files may be deleted.";
  const confirmLabel = zh ? "归档工作区" : "Archive workspace";
  const cancelLabel = zh ? "取消" : "Cancel";
  if (Platform.OS === "web") return confirmDialog({ title, message, confirmLabel, cancelLabel, destructive: true });
  return new Promise((resolve) => {
    Alert.alert(title, message, [
      { text: cancelLabel, style: "cancel", onPress: () => resolve(false) },
      { text: confirmLabel, style: "destructive", onPress: () => resolve(true) },
    ], { cancelable: true, onDismiss: () => resolve(false) });
  });
}

// Pinned SDK types predate warnings, cancellation and directoryLeftBehind.
const archived = z.object({
  workspaceId: archiveWorkspaceId,
  archivedAt: z.string().datetime({ offset: true }),
  error: z.null(),
  canceled: z.literal(false).optional(),
  warnings: z.tuple([]).optional(),
  directoryLeftBehind: z.undefined().optional(),
});

/** Only explicitly archived agents can nominate a workspace. Never rely on board cards or filters. */
export async function archiveWorkspaces(options: {
  paseo: PaseoApi;
  serverId: string;
  tasks: ArchivedTask[];
  asked: Set<string>;
  inspect: Inspect;
  current: () => boolean;
  zh: boolean;
}): Promise<void | "unsupported"> {
  const { paseo, serverId, tasks, asked, inspect, current, zh } = options;
  const unsafe = new Error("Workspace archive not verified.");
  const compatible = (id: string, handle: ArchivedTask["handle"]) => {
    if (!current()) throw ARCHIVE_BOARD_CHANGED;
    const address = handle.address;
    if (!serverId?.trim() || address?.serverId !== serverId || address.agentId !== id) throw unsafe;
    // unarchive marks the 0.23 client floor. Earlier app sessions may bypass
    // warnings even on a modern daemon. Never invoke it as a capability probe.
    if (!("unarchive" in handle) || handle.unarchive === undefined) return false;
    if (typeof handle.unarchive !== "function" || typeof paseo.workspaces?.archive !== "function") throw unsafe;
    return true;
  };
  const checkedHandle = (id: string) => {
    const handle = paseo.agents.ref(id);
    // Losing a capability mid-check is a failure, not a legacy client.
    if (!compatible(id, handle)) throw unsafe;
    return handle;
  };
  const workspaceOf = async ({ id, archivedAt }: ArchivedTask, read: ReturnType<typeof archiveDeadline>) => {
    if (!id?.trim()) throw unsafe;
    const snapshot = await read(() => checkedHandle(id).refresh());
    const agent = snapshot?.agent;
    if (agent?.id !== id || agent.archivedAt !== archivedAt) throw unsafe;
    return archiveWorkspaceId.parse(agent.workspaceId);
  };
  const lookup = archiveDeadline(current, unsafe.message, 60_000, 30_000);
  const archivedIds = new Set(tasks.map(({ id }) => id));
  const candidates = new Map<string, ArchivedTask>();
  for (const task of tasks) {
    // The SDK pins the server ID when it creates a handle. Check both the
    // handle used for the write and a fresh one in case the client reconnected.
    if (!compatible(task.id, task.handle)) return "unsupported";
    candidates.set(await workspaceOf(task, lookup), task);
  }

  for (const [workspaceId, task] of candidates) {
    const { id } = task;
    if (asked.has(workspaceId)) continue;
    const empty = async (recheck: boolean) => {
      const read = archiveDeadline(current, unsafe.message);
      if (recheck && await workspaceOf(task, read) !== workspaceId) throw unsafe;
      const entries = await activeAgents(paseo, read, true);
      // The public directory omits private helpers even with includeInternal.
      // History in the inspect RPC also checks providers missing on this host.
      for (const { agent } of entries) {
        if (archivedIds.has(agent.id)) throw unsafe;
        // Historical IDs need only be unambiguous here. Only the validated
        // target is ever shown to the user or passed to the archive API.
        const member = agent.workspaceId;
        if (typeof member !== "string" || !member || member.trim() !== member) throw unsafe;
        if (member === workspaceId) return false;
      }
      checkedHandle(id);
      const result = await read(() => inspect({ serverId, workspaceId }));
      if (result?.status !== "clear") throw unsafe;
      checkedHandle(id);
      return true;
    };
    if (!await empty(false) || asked.has(workspaceId)) continue;
    asked.add(workspaceId);
    const consent = await archiveDeadline(current, unsafe.message, 120_000)(() => confirmWorkspace(workspaceId, zh));
    if (consent !== true) continue;
    if (!await empty(true)) throw unsafe;
    // Not atomic: a new arrival can still race the native non-force archive.
    const result = await archiveDeadline(current, unsafe.message, 60_000)(() => {
      checkedHandle(id);
      return paseo.workspaces.archive(workspaceId);
    });
    if (archived.parse(result).workspaceId !== workspaceId) throw unsafe;
  }
}
