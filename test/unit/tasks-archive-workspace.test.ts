import type { PaseoApi } from "@getpaseo/client";
import React from "react";
import TestRenderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./helpers/quiet-renderer";
import { useArchiveControl, type ArchiveControl } from "../../client/tasks/actions";
import { setBoardAccess } from "../../client/tasks/board/access";

const ui = vi.hoisted(() => ({
  platform: { OS: "web" }, alert: vi.fn(), confirm: vi.fn(), error: vi.fn(), show: vi.fn(), inspect: vi.fn(),
  language: "en", local: {} as PaseoApi,
}));
vi.mock("react-native", () => ({ Platform: ui.platform, Alert: { alert: ui.alert } }));
vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ui.local,
  useRpc: ({ name }: { name: string }) => name === "tasks.inspect-workspace-archive" ? ui.inspect : undefined,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ useToast: () => ({ error: ui.error, show: ui.show }) }));
vi.mock("../../client/tasks/i18n", () => ({ useTasksLanguage: () => ui.language }));

const now = "2026-12-29T12:00:00Z";
const entry = (id: string, workspaceId: string, parent?: string) => ({
  agent: { id, workspaceId, status: "idle", background: true, labels: parent ? { "paseo.parent-agent-id": parent } : {} },
});
const page = (entries: unknown[] = [], nextCursor: string | null = null, prevCursor: string | null = null) => ({
  entries, pageInfo: { hasMore: nextCursor !== null, nextCursor, prevCursor },
});
function fixture() {
  const events: string[] = [];
  const archive = vi.fn(async (id: string) => { events.push(`agent:${id}`); return { archivedAt: now }; });
  const detach = vi.fn(async (id: string) => { events.push(`detach:${id}`); });
  const refresh = vi.fn(async (id: string) => {
    events.push(`refresh:${id}`);
    return { agent: { id, archivedAt: now, workspaceId: id === "leaf" ? "wks_b" : "wks_a" }, project: null };
  });
  const list = vi.fn().mockImplementation(async () => { events.push("list"); return page(); });
  const workspace = vi.fn().mockImplementation(async (workspaceId: string) => {
    events.push(`workspace:${workspaceId}`);
    return { workspaceId, archivedAt: now, error: null };
  });
  const identity = { serverId: "local", unarchive: vi.fn() as unknown };
  const ref = (id: string) => ({
    address: { agentId: id, serverId: identity.serverId }, unarchive: identity.unarchive,
    refresh: () => refresh(id), archive: () => archive(id), detach: () => detach(id),
  });
  const api = { agents: { ref, list }, workspaces: { archive: workspace } } as unknown as PaseoApi;
  return { api, identity, events, archive, detach, workspace, refresh, list };
}

let host: ReturnType<typeof fixture>;
let renderer: ReactTestRenderer;
let control: ArchiveControl;
function Probe({ hostId }: { hostId: string }) {
  const options = { paseo: ui.local, hostId };
  control = useArchiveControl(options);
  return null;
}
const press = async (...args: Parameters<ArchiveControl["press"]>) => act(async () => control.press(...args));
beforeEach(async () => {
  vi.resetAllMocks();
  host = fixture();
  ui.local = host.api;
  ui.language = "en";
  ui.platform.OS = "web";
  ui.inspect.mockImplementation(async () => { host.events.push("inspect"); return { status: "clear" }; });
  ui.confirm.mockImplementation(() => { host.events.push("confirm"); return true; });
  vi.stubGlobal("confirm", ui.confirm);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await act(async () => { renderer = TestRenderer.create(React.createElement(Probe, { hostId: "local" })); });
});
afterEach(async () => {
  setBoardAccess("owner");
  await act(async () => renderer.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("last-agent workspace archive", () => {
  it("archives the agent without workspace inspection or cleanup for collaborators", async () => {
    setBoardAccess("write");
    await press("parent");
    expect(host.events).toEqual(["agent:parent"]);
    expect(ui.error).not.toHaveBeenCalled();
  });

  it("rechecks ownership after consent before archiving the workspace", async () => {
    ui.confirm.mockImplementationOnce(() => { setBoardAccess("write"); return true; });
    await press("parent");
    expect(ui.confirm).toHaveBeenCalledOnce();
    expect(ui.inspect).toHaveBeenCalledOnce();
    expect(host.workspace).not.toHaveBeenCalled();
  });

  it("uses the archived snapshot and checks twice, with a separate non-force write after consent", async () => {
    await press("parent");
    expect(host.events).toEqual(["agent:parent", "refresh:parent", "list", "inspect", "confirm", "refresh:parent", "list", "inspect", "workspace:wks_a"]);
    expect(ui.inspect).toHaveBeenCalledWith({ serverId: "local", workspaceId: "wks_a" });
    expect(host.workspace.mock.calls).toEqual([["wks_a"]]);
    expect(host.identity.unarchive).not.toHaveBeenCalled();
    const text = ui.confirm.mock.calls[0]![0];
    for (const word of ["wks_a", "last", "hidden", "helpers", "arriv", "stopped", "archived", "terminals", "worktree", "files", "deleted"]) {
      expect(text.toLowerCase()).toContain(word);
    }
    expect(ui.error).not.toHaveBeenCalled();
    expect(control.pending("parent")).toBe(false);
  });

  it("counts idle background children even on a later page, without using board visibility", async () => {
    host.list.mockResolvedValueOnce(page([entry("x", "other")], "more"))
      .mockResolvedValueOnce(page([entry("child", "wks_a", "parent")], null, "more"));
    await press("parent");
    expect(host.list).toHaveBeenNthCalledWith(2, expect.objectContaining({
      page: { limit: 200, cursor: "more" },
      filter: { includeBackground: true, includeInternal: true, includeArchived: false },
    }));
    expect(ui.inspect).not.toHaveBeenCalled();
    expect(ui.confirm).not.toHaveBeenCalled();
    expect(host.workspace).not.toHaveBeenCalled();
    expect(ui.error).not.toHaveBeenCalled();
  });

  it("allows unrelated historical workspace IDs without displaying or archiving them", async () => {
    host.list.mockResolvedValue(page([entry("other", "legacy:host/project name.v1")]));
    await press("parent");
    expect(host.workspace.mock.calls).toEqual([["wks_a"]]);
    expect(ui.confirm.mock.calls[0]![0]).not.toContain("legacy");
    expect(ui.error).not.toHaveBeenCalled();
  });

  it("refuses conflicting active and archived placements for the same ID", async () => {
    host.list.mockResolvedValue(page([entry("parent", "other")]));
    await press("parent");
    expect(ui.confirm).not.toHaveBeenCalled();
    expect(host.workspace).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledOnce();
  });

  it("refuses an empty tail after an advertised next page", async () => {
    host.list.mockResolvedValueOnce(page([entry("sibling", "other")], "more"))
      .mockResolvedValueOnce(page([], null, "more"));
    await press("parent");
    expect(ui.confirm).not.toHaveBeenCalled();
    expect(host.workspace).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledOnce();
  });

  it("does not archive if an agent arrives during confirmation", async () => {
    host.list.mockResolvedValueOnce(page()).mockResolvedValueOnce(page([entry("new", "wks_a")]));
    await press("parent");
    expect(ui.confirm).toHaveBeenCalledOnce();
    expect(host.workspace).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledOnce();
  });

  it("does not use a stale workspace if the archived agent changes placement during confirmation", async () => {
    host.refresh.mockResolvedValueOnce({ agent: { id: "parent", workspaceId: "wks_old", archivedAt: now }, project: null });
    await press("parent");
    expect(ui.confirm).toHaveBeenCalledOnce();
    expect(host.workspace).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledOnce();
  });

  it("does not act when a synchronous browser dialog outlives its deadline", async () => {
    vi.useFakeTimers();
    ui.confirm.mockImplementation(() => { vi.setSystemTime(Date.now() + 180_000); return true; });
    await press("parent");
    expect(host.workspace).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledOnce();
  });

  it("preserves self detach and only considers the archived parent", async () => {
    host.list.mockResolvedValueOnce(page([entry("leaf", "wks_b", "parent")]));
    await press("parent", "self");
    expect(host.events.slice(0, 3)).toEqual(["detach:leaf", "agent:parent", "refresh:parent"]);
    expect(host.workspace.mock.calls).toEqual([["wks_a"]]);
  });

  it.each(["self", "tree"] as const)("gives each %s page and write its own timeout", async (scope) => {
    vi.useFakeTimers();
    const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const childWorkspace = scope === "self" ? "other" : "wks_a";
    host.list.mockImplementationOnce(async () => {
      await delay(16_000);
      return page([entry("child-a", childWorkspace, "parent")], "more");
    }).mockImplementationOnce(async () => {
      await delay(16_000);
      return page([entry("child-b", childWorkspace, "parent")], null, "more");
    });
    host.detach.mockImplementation(() => delay(16_000));
    host.archive.mockImplementation(async () => { await delay(16_000); return { archivedAt: now }; });
    await press("parent", scope);
    await act(async () => { await vi.advanceTimersByTimeAsync(80_000); });
    expect(host.detach.mock.calls).toEqual(scope === "self" ? [["child-a"], ["child-b"]] : []);
    expect(host.archive.mock.calls).toEqual(scope === "self" ? [["parent"]] : [["child-a"], ["child-b"], ["parent"]]);
    expect(host.workspace.mock.calls).toEqual([["wks_a"]]);
    expect(ui.error).not.toHaveBeenCalled();
    expect(control.pending("parent")).toBe(false);
  });

  it("allows sequential tree candidate refreshes to take over 30 seconds in total", async () => {
    vi.useFakeTimers();
    host.list.mockResolvedValueOnce(page([entry("child", "wks_a", "parent")]));
    const refresh = async (id: string) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 16_000));
      return { agent: { id, workspaceId: "wks_a", archivedAt: now }, project: null };
    };
    host.refresh.mockImplementationOnce(refresh).mockImplementationOnce(refresh);
    await press("parent", "tree");
    await act(async () => { await vi.advanceTimersByTimeAsync(32_000); });
    expect(host.refresh.mock.calls).toEqual([["child"], ["parent"], ["parent"]]);
    expect(host.workspace.mock.calls).toEqual([["wks_a"]]);
    expect(ui.error).not.toHaveBeenCalled();
    expect(control.pending("parent")).toBe(false);
  });

  it("stops at a scoped page timeout before the overall scan limit", async () => {
    vi.useFakeTimers();
    host.list.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 31_000));
      return page();
    });
    await press("parent", "tree");
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(host.archive).not.toHaveBeenCalled();
    expect(ui.inspect).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledWith(expect.stringContaining("did not answer"));
    expect(control.pending("parent")).toBe(false);
  });

  it("bounds the entire scoped directory scan even when individual pages answer", async () => {
    vi.useFakeTimers();
    let count = 0;
    host.list.mockImplementation(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 21_000));
      count++;
      return page([entry(`child-${count}`, "other", "parent")], `more-${count}`);
    });
    await press("parent", "self");
    await act(async () => { await vi.advanceTimersByTimeAsync(70_000); });
    expect(host.list).toHaveBeenCalledTimes(3);
    expect(host.detach).not.toHaveBeenCalled();
    expect(host.archive).not.toHaveBeenCalled();
    expect(control.pending("parent")).toBe(false);
    expect(ui.error).toHaveBeenCalledWith(expect.stringContaining("did not answer"));
  });

  it.each(["en", "zh"])("reports a board change, not a timeout, after a partial tree archive (%s)", async (language) => {
    ui.language = language;
    await act(async () => renderer.update(React.createElement(Probe, { hostId: "local" })));
    let current = true;
    host.list.mockResolvedValueOnce(page([entry("child", "wks_a", "parent")]));
    host.archive.mockImplementationOnce(async () => { current = false; return { archivedAt: now }; });
    await press("parent", "tree", host.api, () => current);
    expect(host.archive.mock.calls).toEqual([["child"]]);
    expect(host.refresh).not.toHaveBeenCalled();
    expect(ui.inspect).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledOnce();
    const message = ui.error.mock.calls[0]![0];
    expect(message).toContain(language === "en" ? "board changed" : "看板已更改");
    expect(message).toContain(language === "en" ? "archived 1" : "已归档 1");
    expect(message).not.toMatch(/did not answer|没有响应/);
    expect(control.pending("parent")).toBe(false);
  });

  it("does not commit a late parent archive after a scoped detach timeout", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    host.detach.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    host.list.mockResolvedValueOnce(page([entry("child", "wks_a", "parent")]));
    await press("parent", "self");
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    await act(async () => finish());
    expect(host.archive).not.toHaveBeenCalled();
    expect(ui.inspect).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledOnce();
    expect(control.pending("parent")).toBe(false);
  });

  it("keeps tree confirmation and postorder, then asks once per affected workspace, even if one is declined", async () => {
    host.list.mockResolvedValueOnce(page([entry("child", "wks_a", "parent"), entry("leaf", "wks_b", "child")]));
    ui.confirm.mockReturnValueOnce(true).mockReturnValueOnce(false).mockReturnValueOnce(true);
    await press("parent", "tree");
    expect(host.events.slice(0, 3)).toEqual(["agent:leaf", "agent:child", "agent:parent"]);
    expect(ui.confirm.mock.calls.map(([text]) => text)).toEqual([
      expect.stringContaining("subtasks"), expect.stringContaining("wks_b"), expect.stringContaining("wks_a"),
    ]);
    expect(host.workspace.mock.calls).toEqual([["wks_a"]]);
    expect(ui.error).not.toHaveBeenCalled();
  });

  it("does not start cleanup after partial tree failure", async () => {
    host.list.mockResolvedValueOnce(page([entry("leaf", "wks_b", "parent")]));
    host.archive.mockResolvedValueOnce({ archivedAt: now }).mockRejectedValueOnce(new Error("failed"));
    await press("parent", "tree");
    expect(host.refresh).not.toHaveBeenCalled();
    expect(ui.inspect).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledWith(expect.stringContaining("archived 1"));
  });

  it("stops a tree on an ambiguous archive response, without counting or retrying it", async () => {
    host.list.mockResolvedValueOnce(page([entry("leaf", "wks_b", "parent")]));
    host.archive.mockResolvedValueOnce({ archivedAt: "" });
    await press("parent", "tree");
    expect(host.archive.mock.calls).toEqual([["leaf"]]);
    expect(host.refresh).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledOnce();
  });

  it("keeps agent errors and paths private", async () => {
    host.archive.mockRejectedValueOnce(new Error("/private/path: secret"));
    await press("parent");
    expect(ui.error.mock.calls[0]![0]).not.toMatch(/private|secret/);
    expect(host.refresh).not.toHaveBeenCalled();
  });

  it("uses a localized, cancelable destructive native alert", async () => {
    ui.language = "zh";
    ui.platform.OS = "ios";
    await act(async () => renderer.update(React.createElement(Probe, { hostId: "local" })));
    await press("parent");
    const [title, message, buttons, options] = ui.alert.mock.calls[0]!;
    expect(title + message).toContain("wks_a");
    expect(message).toContain("隐藏");
    expect(buttons.map((b: { style: string }) => b.style)).toEqual(["cancel", "destructive"]);
    expect(options.cancelable).toBe(true);
    await act(async () => options.onDismiss());
    expect(host.workspace).not.toHaveBeenCalled();
    expect(control.pending("parent")).toBe(false);
  });

  it("deduplicates overlapping last-agent checks and honors cancellation", async () => {
    let cancel!: () => void;
    vi.stubGlobal("paseoDesktop", { dialog: { ask: vi.fn(() => new Promise<boolean>((resolve) => {
      host.events.push("asking"); cancel = () => resolve(false);
    })) } });
    await act(async () => { control.press("parent"); control.press("child"); });
    expect(host.events.filter((v) => v === "asking")).toHaveLength(1);
    await act(async () => cancel());
    expect(host.workspace).not.toHaveBeenCalled();
  });

  it("accepts only one native action for overlapping requests", async () => {
    ui.platform.OS = "android";
    await act(async () => { control.press("parent"); control.press("child"); });
    expect(ui.alert).toHaveBeenCalledOnce();
    const accept = ui.alert.mock.calls[0]![2][1].onPress;
    await act(async () => { accept(); accept(); });
    expect(host.workspace.mock.calls).toEqual([["wks_a"]]);
  });

  it("does not skip a failed first workspace check and write to the next workspace late", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    host.list.mockResolvedValueOnce(page([entry("leaf", "wks_b", "parent")]));
    ui.inspect.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve({ status: "clear" }); }));
    await press("parent", "tree");
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    await act(async () => finish());
    expect(ui.confirm).toHaveBeenCalledOnce();
    expect(host.workspace).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledOnce();
  });

  it("archives the remote agent but never consults the local daemon for it", async () => {
    const remote = fixture();
    await press("parent", undefined, remote.api);
    expect(remote.events).toEqual(["agent:parent"]);
    expect(host.events).toEqual([]);
    expect(ui.show).toHaveBeenCalledWith(expect.stringMatching(/remote/i));
    expect(ui.error).not.toHaveBeenCalled();
  });

  it.each(["en", "zh"])("explains an old SDK without treating a successful agent archive as an error (%s)", async (language) => {
    ui.language = language;
    await act(async () => renderer.update(React.createElement(Probe, { hostId: "local" })));
    host.identity.unarchive = undefined;
    await press("parent");
    expect(host.events).toEqual(["agent:parent"]);
    expect(ui.inspect).not.toHaveBeenCalled();
    expect(ui.confirm).not.toHaveBeenCalled();
    expect(host.workspace).not.toHaveBeenCalled();
    expect(ui.show).toHaveBeenCalledWith(expect.stringContaining(language === "en" ? "Update Paseo" : "更新 Paseo"));
    expect(ui.error).not.toHaveBeenCalled();
  });

  it("does not downgrade a server mismatch to an old SDK notice", async () => {
    host.identity.unarchive = undefined;
    host.identity.serverId = "other";
    await press("parent");
    expect(ui.show).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledOnce();
    expect(host.workspace).not.toHaveBeenCalled();
  });

  it("keeps a capability loss after consent visible as an error", async () => {
    ui.confirm.mockImplementationOnce(() => { host.identity.unarchive = undefined; return true; });
    await press("parent");
    expect(ui.confirm).toHaveBeenCalledOnce();
    expect(host.workspace).not.toHaveBeenCalled();
    expect(ui.show).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledWith(expect.stringContaining("Workspace archive not confirmed"));
  });

  it("checks the handle that performed the archive even if later refs point back to the local daemon", async () => {
    host.identity.serverId = "other";
    host.archive.mockImplementationOnce(async () => {
      host.identity.serverId = "local";
      return { archivedAt: now };
    });
    await press("parent");
    expect(host.archive).toHaveBeenCalledOnce();
    expect(ui.inspect).not.toHaveBeenCalled();
    expect(host.workspace).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledOnce();
  });

  it("does not mistake the router for the local API and accepts the actual pinned local owner", async () => {
    const router = fixture();
    function Routed() {
      control = useArchiveControl({ paseo: router.api, hostId: "local" });
      return null;
    }
    await act(async () => renderer.update(React.createElement(Routed)));
    await press("parent", undefined, host.api);
    expect(host.workspace.mock.calls).toEqual([["wks_a"]]);
    expect(router.events).toEqual([]);
  });

  it.each(["wrong server", "wrong agent", "missing workspace", "path", "not archived", "refetch fails", "invalid receipt"])("fails closed: %s", async (reason) => {
    const agent = { id: "parent", workspaceId: "wks_a", archivedAt: now };
    if (reason === "wrong server") host.identity.serverId = "elsewhere";
    if (reason === "wrong agent") agent.id = "different";
    if (reason === "missing workspace") agent.workspaceId = "";
    if (reason === "path") agent.workspaceId = "/private/path";
    if (reason === "not archived") agent.archivedAt = "";
    if (reason === "invalid receipt") host.archive.mockResolvedValueOnce({ archivedAt: "" });
    if (reason === "refetch fails") host.refresh.mockRejectedValueOnce(new Error("/private/path"));
    else host.refresh.mockResolvedValueOnce({ agent, project: null });
    await press("parent");
    expect(ui.inspect).not.toHaveBeenCalled();
    expect(ui.confirm).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledOnce();
    expect(ui.error.mock.calls[0]![0]).not.toContain("/private");
  });

  it.each([
    null, {}, { entries: [] }, page([{}]), page([{ agent: { id: "unknown" } }]),
    page([entry("unknown", "")]), page([entry("unknown", " wks_a")]), page([entry("unknown", "wks_a ")]),
    { entries: [], pageInfo: { hasMore: true, nextCursor: null, prevCursor: null } },
    { entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null, totalCount: 1 } },
    { entries: [], pageInfo: { hasMore: false, nextCursor: "oops", prevCursor: null } },
    page([], null, "wrong"),
    { ...page(), error: "/private/path" },
    page([entry("x", "other")], "cycle"),
  ])("rejects unreliable membership %#", async (badPage) => {
    host.list.mockResolvedValue(badPage);
    await press("parent");
    expect(ui.inspect).not.toHaveBeenCalled();
    expect(host.workspace).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledOnce();
    expect(control.pending("parent")).toBe(false);
  });

  it.each(["before", "after"])("requires a clear inspect %s consent", async (phase) => {
    if (phase === "after") ui.inspect.mockResolvedValueOnce({ status: "clear" });
    ui.inspect.mockResolvedValueOnce({ status: "blocked" });
    await press("parent");
    expect(ui.confirm).toHaveBeenCalledTimes(phase === "before" ? 0 : 1);
    expect(host.workspace).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledOnce();
  });

  it("stops after the owner changed away and back while a native dialog was open", async () => {
    ui.platform.OS = "android";
    await press("parent");
    await act(async () => renderer.update(React.createElement(Probe, { hostId: "other" })));
    await act(async () => renderer.update(React.createElement(Probe, { hostId: "local" })));
    await act(async () => ui.alert.mock.calls[0]![2][1].onPress());
    expect(host.workspace).not.toHaveBeenCalled();
  });

  it.each(["hostId", "api", "address", "card", "unmount"])("does not act on stale consent: %s", async (change) => {
    let stillOn = true;
    ui.platform.OS = "android";
    await press("parent", undefined, host.api, () => stillOn);
    const accept = ui.alert.mock.calls[0]![2][1].onPress;
    if (change === "api") ui.local = fixture().api;
    if (change === "card") stillOn = false;
    if (change === "address") host.identity.serverId = "another";
    await act(async () => {
      if (change === "unmount") renderer.unmount();
      else renderer.update(React.createElement(Probe, { hostId: change === "hostId" ? "another" : "local" }));
    });
    await act(async () => accept());
    expect(host.workspace).not.toHaveBeenCalled();
    if (change === "hostId" || change === "api" || change === "card") {
      expect(ui.error).toHaveBeenCalledWith("Tasks archived. Workspace checks stopped because the board changed.");
    }
  });

  it.each([null, {}, { workspaceId: "wrong" }, { error: "/private/path" }, { archivedAt: null },
    { warnings: ["/private/path"] }, { canceled: true }, { directoryLeftBehind: { path: "/private/path" } },
  ])("does not retry or report an agent failure for a bad workspace response %#", async (result) => {
    host.workspace.mockResolvedValueOnce(result === null || !Object.keys(result).length ? result : { workspaceId: "wks_a", archivedAt: now, error: null, ...result });
    await press("parent");
    expect(host.workspace).toHaveBeenCalledOnce();
    expect(host.archive).toHaveBeenCalledOnce();
    expect(ui.error).toHaveBeenCalledWith(expect.stringMatching(/workspace/i));
    expect(ui.error.mock.calls[0]![0]).not.toMatch(/private|Could not archive:/);
  });

  it.each(["agent", "refresh", "list", "inspect", "workspace"])("bounds %s and never continues from a late answer", async (step) => {
    vi.useFakeTimers();
    let finish!: () => void;
    const deferred = (value: unknown) => new Promise((resolve) => { finish = () => resolve(value); });
    if (step === "agent") host.archive.mockReturnValueOnce(deferred({ archivedAt: now }) as ReturnType<typeof host.archive>);
    if (step === "refresh") host.refresh.mockReturnValueOnce(deferred({ agent: { id: "parent", workspaceId: "wks_a", archivedAt: now } }) as ReturnType<typeof host.refresh>);
    if (step === "list") host.list.mockReturnValueOnce(deferred(page()));
    if (step === "inspect") ui.inspect.mockReturnValueOnce(deferred({ status: "clear" }));
    if (step === "workspace") host.workspace.mockReturnValueOnce(deferred({ workspaceId: "wks_a", archivedAt: now, error: null }));
    await press("parent");
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(control.pending("parent")).toBe(false);
    expect(ui.error).toHaveBeenCalledOnce();
    await act(async () => finish());
    expect(host.workspace).toHaveBeenCalledTimes(step === "workspace" ? 1 : 0);
  });
});
