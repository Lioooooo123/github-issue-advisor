import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "../../entrypoints/sidepanel/App.js";
import * as connection from "../auto-connect.js";

it("opens a history issue on the first click after startup restores the active tab", async () => {
  const cfg = { bridgeUrl: "http://127.0.0.1:4319", token: "", preferredLocalPaths: {} };
  const key = "demo/repo#42";
  const issue = { key, url: "https://github.com/demo/repo/issues/42", title: "Saved issue" };
  const entry = { issueSnapshot: issue, versions: [{ createdAt: "2026-01-01" }] };
  let releaseTab!: (tabs: unknown[]) => void;
  const tab = new Promise<unknown[]>(resolve => { releaseTab = resolve; });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("chrome", {
    runtime: { onMessage: { addListener: vi.fn(), removeListener: vi.fn() } },
    tabs: { query: () => tab },
    storage: { session: { get: async () => ({}) }, local: {
      get: async (storageKey: string | null) => storageKey === null ? { ["advisor:issue:" + key]: entry } : {},
    } },
  });
  const connect = vi.spyOn(connection, "connectBridge").mockResolvedValue({ settings: cfg, health: null, state: "unreachable" });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    const history = host.querySelector<HTMLButtonElement>('button[title="最近分析记录"]')!;
    expect(history.disabled).toBe(true);
    await act(async () => releaseTab([{id: 1, url: "about:blank"}]));
    expect(history.disabled).toBe(false);
    await act(async () => history.click());
    await act(async () => host.querySelector<HTMLButtonElement>(".menu-item")!.click());
    expect(host.querySelector(".topbar-key")?.textContent).toBe(key);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    connect.mockRestore();
    vi.unstubAllGlobals();
  }
});
