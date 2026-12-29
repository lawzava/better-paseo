import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerTasksServer, type HostDaemonAccess } from "../../server/tasks/register";

vi.mock("@getpaseo/plugin/server", () => ({ execCommand: vi.fn() }));

const request = { serverId: "local", workspaceId: "wks_a" };
const clear = { workspaceId: "wks_a", warnings: [], error: null };
function fixture() {
  const daemon = {
    getLastServerInfoMessage: vi.fn().mockReturnValue({ serverId: "local", features: { workspaceArchiveWarnings: true } }),
    inspectWorkspaceArchive: vi.fn().mockResolvedValue({ results: [clear], error: null }),
    fetchAgentHistory: vi.fn().mockResolvedValue({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const connect = vi.fn().mockResolvedValue(daemon);
  type Handler = (input: typeof request) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  const server = {
    handle: (contract: { name: string }, run: Handler) => handlers.set(contract.name, run),
    registerSettings() {},
    addHook: () => () => {},
  } as unknown as PluginServerContext;
  registerTasksServer(server, undefined, undefined, { available: () => true, connect } as HostDaemonAccess);
  return { daemon, connect, check: () => handlers.get("tasks.inspect-workspace-archive")!(request) };
}
afterEach(() => { vi.useRealTimers(); });

describe("local workspace archive inspection", () => {
  it("uses the same warning-capable daemon to check unavailable persisted agents without archived records", async () => {
    const { daemon, check } = fixture();
    expect(await check()).toEqual({ status: "clear" });
    expect(daemon.inspectWorkspaceArchive).toHaveBeenCalledWith(["wks_a"]);
    expect(daemon.fetchAgentHistory).toHaveBeenCalledWith({
      filter: { workspaceId: "wks_a", includeBackground: true, includeArchived: false }, page: { limit: 1 },
    });
    expect(daemon.close).toHaveBeenCalledOnce();
  });

  it.each([null, {}, { serverId: "other", features: { workspaceArchiveWarnings: true } },
    { serverId: "local", features: { workspaceArchiveWarnings: false } },
  ])("rejects unverified daemon %#", async (info) => {
    const { daemon, check } = fixture();
    daemon.getLastServerInfoMessage.mockReturnValue(info);
    expect(await check()).toEqual({ status: "blocked" });
    expect(daemon.inspectWorkspaceArchive).not.toHaveBeenCalled();
    expect(daemon.close).toHaveBeenCalledOnce();
  });

  it("requires the same host through the inspection", async () => {
    const { daemon, check } = fixture();
    daemon.getLastServerInfoMessage.mockReturnValueOnce({ serverId: "local", features: { workspaceArchiveWarnings: true } })
      .mockReturnValue({ serverId: "other", features: { workspaceArchiveWarnings: true } });
    expect(await check()).toEqual({ status: "blocked" });
    expect(daemon.fetchAgentHistory).not.toHaveBeenCalled();
    expect(daemon.close).toHaveBeenCalledOnce();
  });

  it.each(["inspect", "history", "close"])("does not leak %s errors", async (step) => {
    const { daemon, check } = fixture();
    const call = { inspect: daemon.inspectWorkspaceArchive, history: daemon.fetchAgentHistory, close: daemon.close }[step]!;
    call.mockRejectedValueOnce(new Error("/private/path"));
    expect(await check()).toEqual({ status: "blocked" });
    expect(daemon.close).toHaveBeenCalledOnce();
  });

  it.each([null, {}, { results: [clear] }, { error: "/private/path", results: [clear] },
    { error: null, results: [] }, { error: null, results: [clear, clear] },
    ...[{ workspaceId: "other" }, { warnings: ["/private"] }, { warnings: undefined }, { error: "/secret" }, { error: undefined }]
      .map((bad) => ({ error: null, results: [{ ...clear, ...bad }] })),
  ])("requires one exact clean inspection %#", async (result) => {
    const { daemon, check } = fixture();
    daemon.inspectWorkspaceArchive.mockResolvedValue(result);
    expect(await check()).toEqual({ status: "blocked" });
    expect(daemon.fetchAgentHistory).not.toHaveBeenCalled();
    expect(daemon.close).toHaveBeenCalledOnce();
  });

  it.each([null, {}, { entries: [] }, { entries: [{}], pageInfo: { hasMore: false, nextCursor: null } },
    { entries: [], pageInfo: { hasMore: true, nextCursor: "more" } },
    { entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null, totalCount: 1 } },
    { entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null }, searchTruncated: true },
  ])("rejects ambiguous or occupied persisted membership %#", async (result) => {
    const { daemon, check } = fixture();
    daemon.fetchAgentHistory.mockResolvedValue(result);
    expect(await check()).toEqual({ status: "blocked" });
    expect(daemon.close).toHaveBeenCalledOnce();
  });

  it.each(["connect", "inspect", "history", "close"])("bounds %s and closes even a late connection", async (step) => {
    vi.useFakeTimers();
    const { daemon, check, connect } = fixture();
    let finish!: () => void;
    const late = new Promise((resolve) => { finish = () => resolve(daemon); });
    const call = { connect, inspect: daemon.inspectWorkspaceArchive, history: daemon.fetchAgentHistory, close: daemon.close }[step]!;
    call.mockReturnValueOnce(late);
    const result = check();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toEqual({ status: "blocked" });
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(daemon.close).toHaveBeenCalledOnce();
    if (step === "connect") expect(daemon.inspectWorkspaceArchive).not.toHaveBeenCalled();
  });
});
