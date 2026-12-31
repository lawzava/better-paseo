import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import type { PaseoApi, PaseoProviderSnapshotResult, PaseoWorkspace, PaseoWorkspaceListResult } from "@getpaseo/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { Modal, SettingsSelect, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { pluginRoot } from "../../components/focus-ring";
import { HOST_FONT as F, TaskText as Text } from "../typography";
import { canCreateTask, onlineTaskClient, useConfiguredHosts } from "./all-hosts";
import { canWriteBoard } from "./access";
import type { BoardController } from "./use-board";

type Option = { value: string; label: string };
type Provider = PaseoProviderSnapshotResult["entries"][number];
const empty = { project: "", workspace: "", provider: "", model: "", effort: "", mode: "" };
type Draft = typeof empty;

async function projectsFor(api: PaseoApi) {
  const { projects } = await api.projects.list();
  return projects.filter((p) => p.projectId && p.projectRootPath);
}

async function workspacesFor(api: PaseoApi, projectId: string) {
  const result: PaseoWorkspace[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const { entries, pageInfo }: PaseoWorkspaceListResult = await api.workspaces.list({ filter: { projectId }, page: { limit: 100, cursor } });
    result.push(...entries.filter((w) => w.projectId === projectId && w.workspaceDirectory && !w.archivingAt &&
      !w.background && !w.internal && (!w.setupStatus || w.setupStatus === "completed")));
    if (!pageInfo.hasMore) return result;
    if (!pageInfo.nextCursor || seen.has(pageInfo.nextCursor)) throw new Error("Invalid workspace page");
    cursor = pageInfo.nextCursor;
    seen.add(cursor);
  }
}

async function providersFor(api: PaseoApi, cwd: string) {
  const { entries } = await api.providers.waitForReady({ cwd });
  return entries.filter((entry) => entry.enabled && entry.status === "ready" && !entry.provider.includes("/"))
    .map((entry) => ({ ...entry, models: entry.models?.filter((m) => m.isSelectable !== false && m.id && m.provider === entry.provider) ?? [] }))
    .filter((entry) => entry.models.length);
}

function configFor(entries: Provider[], draft: Draft) {
  const provider = entries.find((entry) => entry.provider === draft.provider);
  const model = provider?.models?.find((m) => m.id === draft.model);
  if (!provider || !model) return;
  // Even the first advertised mode may bypass approvals. Require an explicit choice.
  if ((provider.modes?.length || draft.mode) && !provider.modes?.some((m) => m.id === draft.mode)) return;
  if (draft.effort && !model.thinkingOptions?.some((o) => o.id === draft.effort)) return;
  return {
    provider: `${provider.provider}/${model.id}`,
    ...(draft.mode ? { modeId: draft.mode } : {}),
    ...(draft.effort ? { thinkingOptionId: draft.effort } : {}),
  };
}

// Keep each result tied to its exact connection and selection, even before effect cleanup.
function useOptions<T>(api: PaseoApi | undefined, key: string, revision: number, load: (api: PaseoApi, key: string) => Promise<T[]>) {
  const [result, set] = useState<{ api: PaseoApi; key: string; revision: number; items?: T[] }>();
  useEffect(() => {
    if (!api || !key) { set(undefined); return; }
    let active = true;
    load(api, key).then(
      (items) => { if (active) set({ api, key, revision, items }); },
      () => { if (active) set({ api, key, revision }); },
    );
    return () => { active = false; };
  }, [api, key, revision, load]);
  const current = result && result.api === api && result.key === key && result.revision === revision ? result : null;
  return { items: current?.items ?? [], loading: !!api && !!key && !current, failed: !!current && !current.items };
}

export function QuickTask({ board, theme, close }: { board: BoardController; theme: PluginTheme; close(): void }) {
  const strings = board.strings.quick;
  const colors = theme.colors;
  const toast = useToast();
  const hosts = useConfiguredHosts();
  const own = usePaseo();
  const online = hosts.filter((h) => h.status === "online");
  const [host, setHost] = useState(() => board.params.hosts.length === 1 ? board.params.hosts[0]! : board.hostId);
  const [draft, setDraft] = useState(empty);
  const [prompt, setPrompt] = useState("");
  const [revision, reload] = useState(0);
  const [state, setState] = useState<"idle" | "checking" | "sending" | "stale" | "uncertain">("idle");
  // Synchronous guard for double presses and for callbacks from a cancelled request.
  const locked = useRef<{ sent: boolean } | "closed" | "uncertain" | null>(null);
  const resolve = () => {
    // Hiding the pane or tab does not disconnect its host or cancel a create.
    const client = onlineTaskClient(hosts, host);
    if (host === board.hostId ? !canWriteBoard() : client === own) return;
    return client;
  };
  const api = resolve();
  const connection = useRef(api);
  const latest = useRef<{ resolve: typeof resolve; draft: Draft; prompt: string } | null>(null);
  useLayoutEffect(() => {
    if (connection.current !== api) {
      const request = locked.current;
      if (!request) setDraft(empty);
      else if (typeof request === "object") {
        // The SDK may keep a create pending indefinitely during reconnect.
        // Before sending we can abandon verification; afterwards never retry.
        locked.current = request.sent ? "uncertain" : null;
        setState(request.sent ? "uncertain" : "stale");
      }
    }
    connection.current = api;
    latest.current = { resolve, draft, prompt };
    return () => { latest.current = null; };
  });
  const projects = useOptions(api, host, revision, projectsFor);
  const project = projects.items.find((p) => p.projectId === draft.project);
  const workspaces = useOptions(api, project?.projectId ?? "", revision, workspacesFor);
  const fresh = draft.workspace === "new" && project?.projectKind === "git";
  const workspace = workspaces.items.find((w) => w.id === draft.workspace);
  const cwd = fresh ? project?.projectRootPath : workspace?.workspaceDirectory;
  const providers = useOptions(api, cwd ?? "", revision, providersFor);
  const provider = providers.items.find((entry) => entry.provider === draft.provider);
  const model = provider?.models.find((m) => m.id === draft.model);
  const pending = state === "checking" || state === "sending";
  const blocked = pending || state === "uncertain";
  const failed = [projects, workspaces, providers].some((s) => s.failed) || state === "stale";
  const loading = [projects, workspaces, providers].some((s) => s.loading);
  const disabled = blocked || failed || loading || !cwd || !prompt.trim() || !configFor(providers.items, draft);

  function reset(nextHost: string) {
    if (locked.current) return;
    setHost(nextHost);
    setDraft(empty);
    setState("idle");
    reload((n) => n + 1);
  }

  async function submit() {
    if (disabled || locked.current || !api || !project || !cwd || latest.current?.draft !== draft || latest.current.prompt !== prompt) return;
    const request = { sent: false };
    locked.current = request;
    setState("checking");
    try {
      // Re-read before the only write. Discard disconnected and replaced clients, even
      // if their replacements advertise identical project/workspace/provider IDs.
      if (latest.current.resolve() !== api) throw new Error("Connection changed");
      const [currentProjects, currentProviders, currentWorkspaces] = await Promise.all([
        projectsFor(api), providersFor(api, cwd), fresh ? [] : workspacesFor(api, draft.project),
      ]);
      if (locked.current !== request || !latest.current) return;
      if (latest.current.resolve() !== api || !(await canCreateTask(api))) throw new Error("Access changed");
      if (locked.current !== request || !latest.current) return;
      const target = currentProjects.find((p) => p.projectId === draft.project && p.projectRootPath === project.projectRootPath);
      const existing = currentWorkspaces.find((w) => w.id === draft.workspace && w.workspaceDirectory === cwd);
      const config = configFor(currentProviders, draft);
      if (latest.current?.resolve() !== api || !target || !config || (fresh ? target.projectKind !== "git" : !existing)) {
        throw new Error("Selection changed");
      }
      const agent = { config, prompt: prompt.trim() };
      request.sent = true;
      setState("sending");
      if (fresh) {
        await api.workspaces.create({
          source: { kind: "worktree", projectId: draft.project, cwd, action: "branch-off" },
          agent: { ...agent, cwd },
        });
      } else {
        await api.workspaces.ref(existing!).agents.create(agent);
      }
    } catch {
      // A transport failure can mean the workspace or agent already exists. Never
      // repeat that request, including from a second press in the same event tick.
      if (locked.current !== request || !latest.current) return;
      locked.current = request.sent ? "uncertain" : null;
      setState(request.sent ? "uncertain" : "stale");
      return;
    }
    if (locked.current !== request || !latest.current) return;
    locked.current = "closed";
    close();
    toast.show(strings.success, { variant: "success" });
  }

  function select(name: keyof Draft | "host", value: string, options: Option[], change: (value: string) => void, optional = false) {
    return <SettingsSelect testID={`quick-task-${name}`} label={strings[name]} value={value}
      disabled={blocked || !options.length} options={[{ value: "", label: optional ? strings.default : strings.choose }, ...options]}
      onValueChange={(next) => { if (!locked.current) change(next); }} />;
  }
  const choices = workspaces.items.map((w) => ({ value: w.id, label: `${w.title || w.name} · ${w.workspaceDirectory}` }));
  if (project?.projectKind === "git") choices.unshift({ value: "new", label: strings.fresh });
  const message = state === "uncertain" ? strings.uncertain : state === "sending" ? strings.unconfirmed : failed ? strings.stale :
    !online.length ? strings.offline : host && !api ? strings.stale : loading ? strings.loading :
    api && !projects.items.length ? strings.noProjects : project && !choices.length ? strings.noWorkspace :
    cwd && !providers.items.length ? strings.noModels : null;
  const button = (name: string, label: string, press: () => void, off: boolean, primary = false) => (
    <Pressable testID={`quick-task-${name}`} accessibilityRole="button" accessibilityLabel={label} disabled={off}
      accessibilityState={{ disabled: off }} onPress={press}
      style={{ minHeight: 44, flexGrow: 1, paddingHorizontal: 12, justifyContent: "center", alignItems: "center",
        borderRadius: 12, backgroundColor: primary ? colors.accent : colors.surface2, opacity: off ? 0.5 : 1 }}>
      <Text style={{ fontSize: F.base, color: primary ? colors.accentForeground : colors.foreground }}>{label}</Text>
    </Pressable>
  );
  const cancel = () => {
    if (locked.current === "closed") return;
    locked.current = "closed";
    close();
  };
  return (
    <Modal open={board.visible} title={strings.title} onOpenChange={(open) => { if (!open) cancel(); }}>
      <Modal.Content>
        <View {...pluginRoot} testID="quick-task-dialog" style={{ gap: 12, minWidth: 0 }}>
          {select("host", online.some((h) => h.serverId === host) ? host : "",
            online.map((h) => ({ value: h.serverId, label: h.label === h.serverId ? h.label : `${h.label} · ${h.serverId}` })), reset)}
          {select("project", draft.project, projects.items.map((p) => ({ value: p.projectId,
            label: `${p.projectCustomName || p.projectDisplayName} · ${p.projectRootPath}` })), (project) => setDraft({ ...empty, project }))}
          {select("workspace", draft.workspace, choices, (workspace) => setDraft({ ...empty, project: draft.project, workspace }))}
          {select("provider", draft.provider, providers.items.map((p) => ({ value: p.provider, label: p.label || p.provider })),
            (provider) => setDraft({ ...draft, provider, model: "", mode: "", effort: "" }))}
          {select("model", draft.model, provider?.models.map((m) => ({ value: m.id, label: m.label })) ?? [],
            (model) => setDraft({ ...draft, model, effort: "", mode: "" }))}
          {model?.thinkingOptions?.length ? select("effort", draft.effort, model.thinkingOptions.map((o) => ({ value: o.id, label: o.label })),
            (effort) => setDraft({ ...draft, effort }), true) : null}
          {provider?.modes?.length ? select("mode", draft.mode, provider.modes.map((m) => ({ value: m.id, label: m.label })),
            (mode) => setDraft({ ...draft, mode })) : null}
          <Text style={{ fontSize: F.base, color: colors.foreground }}>{strings.prompt}</Text>
          <TextInput testID="quick-task-prompt" accessibilityLabel={strings.prompt} multiline editable={!blocked} value={prompt}
            onChangeText={setPrompt} style={{ minHeight: 100, maxHeight: 200, textAlignVertical: "top", fontSize: F.base,
              borderColor: colors.border, borderWidth: 1, borderRadius: 8, padding: 12, color: colors.foreground, backgroundColor: colors.surface0 }} />
          {message ? <Text testID="quick-task-error" accessibilityRole="alert"
            style={{ fontSize: F.base, color: loading ? colors.foregroundMuted : colors.statusWarning }}>{message}</Text> : null}
          {message && !loading && !blocked ? button("reload", strings.reload, () => reset(host), false) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {button("cancel", state === "sending" || state === "uncertain" ? strings.close : strings.cancel, cancel, false)}
            {button("submit", pending ? strings.pending : strings.submit, submit, disabled, true)}
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
