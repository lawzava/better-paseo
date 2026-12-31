import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./helpers/quiet-renderer";
import { DetailChat, useDetailChat } from "../../client/tasks/cards/detail-chat";
import type { TaskCard } from "../../client/tasks/model";

vi.mock("react-native", async () => import("./helpers/rn-mock"));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  AgentChat: (props: Record<string, unknown>) => React.createElement("AgentChat", props),
}));
vi.mock("../../client/details/file-preview", () => ({
  SidebarFileBleedContext: React.createContext(null),
  SidebarFileBleed: ({ children }: React.PropsWithChildren) => children,
  SidebarFilePanel: ({ children }: React.PropsWithChildren) => children,
}));
vi.mock("../../client/tasks/cards/card-hints", () => ({ BoardTips: () => null, tipProps: () => ({}) }));
vi.mock("../../client/components/selection-actions", () => ({ selectionWithComposer: {} }));

const card = { id: "agent-1", title: "Test" } as TaskCard;
const request = { hostId: "local" };
let renderer: TestRenderer.ReactTestRenderer;

function Inline(props: { card: TaskCard; hostId: string; request: { hostId: string } }) {
  const chat = useDetailChat({ hostId: props.hostId, visible: true }, props.card, props.request);
  if (!chat.preview || !chat.host) return null;
  return React.createElement(DetailChat, {
    phone: true, card: props.card, hostId: chat.host, zh: false,
    theme: {} as never, tokens: { card: {} } as never, onBack: () => chat.setPreview(false),
  });
}

function show(selected = card, hostId = "local", press = request) {
  act(() => renderer.update(React.createElement(Inline, { card: selected, hostId, request: press })));
}

const chat = () => renderer.root.findAll((node) => (node.type as unknown) === "AgentChat")[0]?.props;
const modal = () => renderer.root.find((node) => (node.type as unknown) === "Modal").props;

describe("inline chat", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("__rnMockOS", "web");
    act(() => { renderer = TestRenderer.create(React.createElement(Inline, { card, hostId: "local", request })); });
  });
  afterEach(() => {
    act(() => renderer.unmount());
    vi.unstubAllGlobals();
  });

  it("does not transfer a press to the same local id on another host or replay it on return", () => {
    expect(chat()).toMatchObject({ agentId: "agent-1", hostId: "local" });
    show(card, "other");
    expect(chat()).toBeUndefined();
    show();
    expect(chat()).toBeUndefined();
    show(card, "other", { hostId: "other" });
    expect(chat()).toMatchObject({ agentId: "agent-1", hostId: "other" });
  });

  it("requires a fresh press after changing selection or losing the target", () => {
    show({ ...card, id: "agent-2" });
    expect(chat()).toBeUndefined();
    show();
    expect(chat()).toBeUndefined();
    const host = { id: "remote", label: "Remote", local: false, online: true };
    const remotePress = { hostId: host.id };
    show({ ...card, host }, "local", remotePress);
    expect(chat()).toMatchObject({ agentId: "agent-1", hostId: "remote" });
    show({ ...card, host: { ...host, online: false } }, "local", remotePress);
    expect(chat()).toBeUndefined();
    show({ ...card, host }, "local", remotePress);
    expect(chat()).toBeUndefined();
  });

  it.each(["button", "select", '[role="checkbox"]', '[role="radio"]', '[role="switch"]', '[role="link"]', '[role="textbox"]'])(
    "leaves Backspace and modal Escape to a focused %s in phone chat", (control) => {
      const container = { contains: (node: unknown): boolean => node === target };
      const target = {
        closest(selector: string): object | null {
          if (selector === '[data-testid="detail-chat"]') return container;
          return selector.split(/,\s*/).includes(control) ? target : null;
        },
      };
      vi.stubGlobal("document", { activeElement: target });
      const event = { key: "Backspace", target, nativeEvent: {}, preventDefault: vi.fn(), stopPropagation: vi.fn() };
      act(() => modal().onKeyDown(event));
      expect(event.preventDefault).not.toHaveBeenCalled();
      act(() => modal().onRequestClose());
      expect(chat()?.agentId).toBe("agent-1");
    },
  );

  it("leaves Backspace to text entry outside the embedded phone conversation", () => {
    const target = { closest: (selector: string) => selector.split(/,\s*/).includes("textarea") ? {} : null };
    const event = { key: "Backspace", target, nativeEvent: {}, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    act(() => modal().onKeyDown(event));
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(chat()?.agentId).toBe("agent-1");
  });

  const backKeys = ["Backspace", "Escape"].flatMap((key) => ["background", "header"].map((focus) => ({ key, focus })));
  it.each(backKeys)("returns to the summary from the phone chat $focus with $key", ({ key, focus }) => {
    const target = { closest: (selector: string) => focus === "header" && selector.split(/,\s*/).includes('[role="button"]') ? {} : null };
    vi.stubGlobal("document", { activeElement: target });
    act(() => {
      if (key === "Escape") modal().onRequestClose();
      else modal().onKeyDown({ key, target, nativeEvent: {}, preventDefault() {}, stopPropagation() {} });
    });
    expect(chat()).toBeUndefined();
    show();
    expect(chat()).toBeUndefined();
  });
});
