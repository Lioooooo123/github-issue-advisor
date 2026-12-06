import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SettingsView } from "../../entrypoints/sidepanel/SettingsView.js";

it("keeps a rejected pairing draft editable and saves only after successful verification", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ code: "unauthorized" }, { status: 401 }))
    .mockResolvedValueOnce(Response.json({
      version: "1", selectedAgentId: "demo", agents: [], scanRoots: [], repoOverrides: {},
    }));
  vi.stubGlobal("fetch", fetchMock);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onSaved = vi.fn();
  try {
    await act(async () => root.render(<SettingsView
      settings={{ bridgeUrl: "http://127.0.0.1:4319", token: "draft", preferredLocalPaths: {} }}
      health={null} onHealthRead={() => {}} onBack={() => {}} onSaved={onSaved}
    />));
    const submit = host.querySelector<HTMLButtonElement>("button.btn-primary")!;
    await act(async () => submit.click());
    expect(onSaved).not.toHaveBeenCalled();
    const input = host.querySelector<HTMLInputElement>("#bridge-token")!;
    expect(input.value).toBe("draft");
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    await act(async () => submit.click());
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(input.hasAttribute("aria-invalid")).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["acp", "cli"] as const)("requires confirmation and handles mismatching %s readback", async transport => {
  const health = {
    ok: true, version: "1", selectedAgentId: "a", configPath: "", ghAvailable: false,
    agents: ["a", "b", "c"].map(id => ({ id, label: id.toUpperCase(), available: true, transport: id === "b" ? transport : "acp" as const,
      readOnlyVerified: true, readOnlyNote: "", commandPreview: id })),
    agentSessionOptions: {}, scanRoots: [], repoOverrides: {},
  };
  const writes = vi.fn();
  const onHealthRead = vi.fn();
  let actualAgent = "a";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/probe")) return Response.json({
      agentId: JSON.parse(String(init.body)).agentId, options: [],
      readOnlyModes: JSON.parse(String(init.body)).agentId === "b" && transport === "cli" ? [] : ["plan"],
    });
    if (init.method === "PUT") {
      writes();
      actualAgent = writes.mock.calls.length === 1 ? "c" : "b";
    }
    return Response.json({ ...health, selectedAgentId: actualAgent });
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onSaved = vi.fn();
  try {
    await act(async () => root.render(<SettingsView health={health} settings={{
      bridgeUrl: "http://127.0.0.1:4319", token: "test", preferredLocalPaths: {},
    }} onHealthRead={onHealthRead} onBack={() => {}} onSaved={onSaved} />));
    const agent = host.querySelector<HTMLInputElement>('input[type="radio"][value="b"]')!;
    expect(host.querySelector<HTMLInputElement>('input[value="a"]')?.checked).toBe(true);
    await act(async () => agent.click());
    expect(agent.checked).toBe(true);
    expect(writes).not.toHaveBeenCalled();
    const submit = host.querySelector<HTMLButtonElement>("button[type=submit]")!;
    await act(async () => submit.click());
    expect(writes).not.toHaveBeenCalled();
    expect(host.textContent).toContain("确认应用");
    expect(document.activeElement).toBe(host.querySelector(".settings-review"));
    expect(host.querySelector(".settings-review")?.nextElementSibling?.querySelector("button")).toBe(submit);
    await act(async () => submit.click());
    expect(writes).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("不一致");
    await act(async () => submit.click());
    expect(host.querySelector(".settings-review")?.textContent).toContain("C → B");
    onSaved.mockRejectedValueOnce(new Error("storage unavailable"));
    await act(async () => submit.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("本地设置");
    await act(async () => submit.click());
    expect(onHealthRead.mock.calls.map(([state]) => state.selectedAgentId)).toEqual(["c", "b"]);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(onSaved).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("opens installation help when no agents are available and shows newly detected choices", async () => {
  const missing = { id: "codex-cli", label: "Codex（CLI 直连）", transport: "cli" as const, available: false,
    readOnlyVerified: true, readOnlyNote: "", commandPreview: "codex exec" };
  const health = { ok: true, version: "1", selectedAgentId: missing.id, agents: [missing],
    agentSessionOptions: {}, scanRoots: [], repoOverrides: {}, configPath: "", ghAvailable: true };
  const readHealth = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string) => Response.json(url.endsWith("/probe")
    ? { agentId: missing.id, options: [], readOnlyModes: [] }
    : { ...health, scanRoots: ["/new-root"], ghAvailable: false, agents: [{ ...missing, available: true }] }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SettingsView settings={{
      bridgeUrl: "http://127.0.0.1:4319", token: "test", preferredLocalPaths: {},
    }} health={health} onHealthRead={readHealth} onBack={() => {}} onSaved={() => {}} />));
    const button = (label: string) => Array.from(host.querySelectorAll("button")).find(node => node.textContent?.includes(label))!;
    expect(host.querySelector('input[type="radio"]')).toBeNull();
    await act(async () => button("查看安装选项").click());
    expect(document.activeElement?.parentElement?.matches("details[open]")).toBe(true);
    await act(async () => button("安装后重新检测").click());
    expect(host.querySelector<HTMLInputElement>('input[value="codex-cli"]')?.checked).toBe(true);
    expect(host.textContent).toContain("已检测到所需 CLI 参数");
    await act(async () => button("重新检测配置").click());
    expect(button("重新检测配置").closest("details")?.querySelector('[role="status"]')?.textContent).toBe("已刷新配置 · 1 个可用 Agent");
    expect(button("安装后重新检测").closest("details")?.textContent).not.toContain("已刷新配置");
    expect(readHealth).toHaveBeenLastCalledWith(expect.objectContaining({scanRoots: ["/new-root"], ghAvailable: false}));
    expect(host.textContent).toContain("/new-root");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("reports a failed connection retest with the previously verified credentials", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SettingsView
      settings={{ bridgeUrl: "http://127.0.0.1:4319", token: "test", preferredLocalPaths: {} }}
      health={{ ok:true, version:"1", selectedAgentId:"a", agents:[], configPath:"", ghAvailable:true,
        agentSessionOptions:{}, scanRoots:[], repoOverrides:{} }}
      onHealthRead={() => {}} onBack={() => {}} onSaved={() => {}} />));
    const details = host.querySelector("#bridge-url")!.closest("details")!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
    await act(async () => host.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("无法连接");
    expect(details.querySelector("summary")?.textContent).toContain("连接失败");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([true, false])("reviews and clears a saved CLI model when model support is %s", async supportsModel => {
  const health = {
    ok: true, version: "1", selectedAgentId: "codex-cli", configPath: "", ghAvailable: true,
    agents: [{ id: "codex-cli", label: "Codex", available: true, transport: "cli" as const,
      readOnlyVerified: true, readOnlyNote: "", commandPreview: "codex exec" }],
    agentSessionOptions: { "codex-cli": { model: "old-model" }, "claude-cli": { model: "sonnet" } },
    scanRoots: [], repoOverrides: {},
  };
  const writes: unknown[] = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/probe")) return Response.json({
      agentId: "codex-cli", options: [], readOnlyModes: [], cliModelSuggestions: supportsModel ? ["new-model"] : undefined,
    });
    if (init.method === "PUT") writes.push(JSON.parse(String(init.body)));
    return Response.json(writes.length ? { ...health, agentSessionOptions: { "claude-cli": { model: "sonnet" } } } : health);
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onSaved = vi.fn();
  try {
    await act(async () => root.render(<SettingsView health={health} settings={{
      bridgeUrl: "http://127.0.0.1:4319", token: "test", preferredLocalPaths: {},
    }} onHealthRead={() => {}} onBack={() => {}} onSaved={onSaved} />));
    if (supportsModel) {
      const select = host.querySelector<HTMLSelectElement>("select#cli-model");
      expect(select?.value).toBe("old-model");
      expect(Array.from(select!.options, option => option.value)).toEqual(["", "old-model", "new-model"]);
      const choose = async (value: string) => act(async () => {
        select!.value = value;
        select!.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await choose("new-model");
      await act(async () => host.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
      expect(host.querySelector(".settings-review")?.textContent).toContain("old-model → new-model");
      expect(writes).toEqual([]);
      await choose("");
    } else {
      const reset = Array.from(host.querySelectorAll("button")).find(node => node.textContent === "恢复 CLI 默认");
      expect(reset).toBeDefined();
      await act(async () => reset!.click());
    }
    const submit = host.querySelector<HTMLButtonElement>("button[type=submit]")!;
    await act(async () => submit.click());
    expect(host.querySelector(".settings-review")?.textContent).toContain("old-model → CLI 默认");
    expect(writes).toEqual([]);
    await act(async () => submit.click());
    expect(writes).toEqual([{ selectedAgentId: "codex-cli", agentSessionOptions: {} }]);
    expect(onSaved).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps model drafts while comparing agents and applies only the reviewed choice", async () => {
  const agents = ["codex", "claude"].map(id => ({ id, label: id, transport: "cli" as const,
    available: true, readOnlyVerified: true, readOnlyNote: "", commandPreview: id }));
  const health = { ok: true, version: "1", selectedAgentId: "codex", configPath: "", ghAvailable: true,
    agents, agentSessionOptions: {} as Record<string, Record<string, string>>, scanRoots: [], repoOverrides: {} };
  const writes: unknown[] = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = init.body && JSON.parse(String(init.body));
    if (url.endsWith("/probe")) return Response.json({ agentId: body.agentId, options: [], readOnlyModes: [],
      cliModelSuggestions: body.agentId === "codex" ? ["model-a"] : ["sonnet"] });
    if (init.method === "PUT") {
      writes.push(body);
      health.selectedAgentId = body.selectedAgentId;
      health.agentSessionOptions = { ...health.agentSessionOptions, [body.selectedAgentId]: body.agentSessionOptions };
    }
    return Response.json(health);
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SettingsView health={{...health}} settings={{
      bridgeUrl: "http://127.0.0.1:4319", token: "test", preferredLocalPaths: {},
    }} onBack={() => {}} onSaved={() => {}} onHealthRead={() => {}} />));
    const model = () => host.querySelector<HTMLSelectElement>("#cli-model")!;
    const choose = (value: string) => act(async () => {
      model().value = value;
      model().dispatchEvent(new Event("change", { bubbles: true }));
    });
    const swap = (id: string) => act(async () => host.querySelector<HTMLInputElement>(`input[value="${id}"]`)!.click());
    const submit = () => act(async () => host.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
    await choose("model-a");
    await swap("claude");
    await choose("sonnet");
    await swap("codex");
    expect(model().value).toBe("model-a");
    expect(host.querySelector(".settings-current")?.textContent).toContain("model-a");
    await swap("claude");
    expect(model().value).toBe("sonnet");
    await choose("");
    await choose("sonnet");
    await submit();
    await act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === "继续编辑")!.click());
    expect(document.activeElement).toBe(model());
    await submit();
    expect(writes).toEqual([]);
    await submit();
    expect(writes).toEqual([{ selectedAgentId: "claude", agentSessionOptions: { model: "sonnet" } }]);
    await swap("codex");
    expect(model().value).toBe("model-a");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["refresh", "save"])("ignores a pending %s after Settings unmounts", async action => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let finish!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { finish = resolve; })));
  const onSaved = vi.fn();
  const onHealthRead = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const health = { ok: true, version: "1", selectedAgentId: "a", agents: [], configPath: "",
    ghAvailable: true, agentSessionOptions: {}, scanRoots: [], repoOverrides: {} };
  try {
    await act(async () => root.render(<SettingsView settings={{
      bridgeUrl: "http://127.0.0.1:4319", token: "test", preferredLocalPaths: {},
    }} health={action === "save" ? null : health} onSaved={onSaved} onHealthRead={onHealthRead} onBack={() => {}} />));
    const button = action === "save" ? host.querySelector<HTMLButtonElement>("button[type=submit]")
      : Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes("重新检测配置"));
    await act(async () => button!.click());
    await act(async () => root.unmount());
    await act(async () => finish(Response.json(health)));
    expect(onSaved).not.toHaveBeenCalled();
    expect(onHealthRead).not.toHaveBeenCalled();
  } finally { host.remove(); vi.unstubAllGlobals(); }
});
