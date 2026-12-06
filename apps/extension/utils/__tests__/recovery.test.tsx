import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeHealth, IssueSession } from "@issue-advisor/shared";
import { App } from "../../entrypoints/sidepanel/App.js";
import * as api from "../bridge-api.js";
import * as connection from "../auto-connect.js";
import { loadIssueSession, saveIssueSession } from "../storage.js";

const cfg = { bridgeUrl: "http://127.0.0.1:4319", token: "test", preferredLocalPaths: {} };
const issue = {
  key: "a/b#1",
  owner: "a",
  repo: "b",
  number: 1,
  url: "https://github.com/a/b/issues/1",
  title: "Issue",
  body: "",
  labels: [],
  comments: [],
  source: "gh" as const,
  truncated: false,
  capturedAt: "2026-01-01",
};
const health = {
  selectedAgentId: "test",
  agents: [],
  scanRoots: [],
  repoOverrides: {},
} as unknown as BridgeHealth;
const version = (n: number) => ({
  version: n,
  result: {
    summary: "summary " + n,
    steps: [{ id: "s", text: "x", codeRefs: [] }],
    removedSteps: [],
    openQuestions: [],
    referencedFiles: [],
    changeNote: null,
  },
  createdAt: new Date(n * 1000).toISOString(),
  repoContext: { mode: "issue_only" as const, owner: "a", repo: "b" },
  supplement: "context-" + n,
  agentId: "test",
  acpSessionId: null,
});
const key = "advisor:issue:" + issue.key;
function browser(data: Record<string, unknown> = {}) {
  const addListener = vi.fn();
  const storage = {
    get: async (k: string | null) => (k ? { [k]: data[k] } : { ...data }),
    set: vi.fn(async (v: object) => {
      Object.assign(data, v);
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const k of [keys].flat()) delete data[k];
    }),
  };
  vi.stubGlobal("chrome", {
    windows: { getCurrent: async () => ({ id: 7 }) },
    tabs: { query: async () => [{ id: 1, url: issue.url }] },
    storage: { local: storage, session: { get: async () => ({}) } },
    runtime: { onMessage: { addListener, removeListener() {} } },
  });
  return { ...storage, addListener };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("retains 40 recent sessions, skips malformed data, and frees space on quota errors", async () => {
  const data: Record<string, unknown> = { [key]: { versions: "bad" }, unrelated: true };
  const storage = browser(data);
  expect(await loadIssueSession(issue.key)).toBeNull();
  data[key] = { issueSnapshot: issue, versions: [{ ...version(1), result: { steps: "broken" } }] };
  expect(await loadIssueSession(issue.key)).toBeNull();
  const session = (n: number): IssueSession => ({
    issueSnapshot: { ...issue, key: "a/b#" + n },
    versions: [version(n)],
    completedStepIds: [],
    acpSessionId: null,
  });
  for (let n = 1; n <= 41; n++) await saveIssueSession(session(n));
  expect(await loadIssueSession("a/b#1")).toBeNull();
  expect(Object.keys(data)).toHaveLength(41);
  await saveIssueSession(session(0));
  expect(await loadIssueSession("a/b#0")).toBeNull();
  expect(await loadIssueSession("a/b#2")).toBeTruthy();
  storage.set.mockRejectedValueOnce(new Error("QUOTA_BYTES quota exceeded"));
  await saveIssueSession(session(41));
  expect(await loadIssueSession("a/b#2")).toBeNull();
  expect(data.unrelated).toBe(true);
});

it.each(["reconnect", "history", "disconnect", "trace"])("recovers the panel on %s", async (scenario) => {
  const storage = browser(
    scenario === "history"
      ? { [key]: { issueSnapshot: issue, versions: [version(1), version(2)] } }
      : {},
  );
  const connect = vi
    .spyOn(connection, "connectBridge")
    .mockResolvedValue({ settings: cfg, health, state: "connected" });
  if (scenario === "reconnect")
    connect.mockResolvedValueOnce({ settings: cfg, health: null, state: "unreachable" });
  const resolve = vi
    .spyOn(api, "resolveRepo")
    .mockResolvedValue({ status: "not_found", candidates: [] });
  const latest = vi.spyOn(api, "fetchLatestRun").mockResolvedValue({ found: false });
  vi.spyOn(api, "fetchIssueFromBridge").mockResolvedValue(issue);
  vi.spyOn(api, "pingBridge").mockResolvedValue(scenario !== "disconnect");
  vi.spyOn(api, "analyzeIssueStream").mockImplementation(async (_, __, ___, handle) => {
    handle({ type: "run_started", runId: "trace-7", issueKey: issue.key, agentId: "test", agentLabel: "Test" });
    if (scenario === "disconnect") throw new TypeError("network error");
    if (scenario === "trace") handle({ type: "error", code: "internal_error", message: "failed", runId: "trace-7" });
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.spyOn(navigator, "clipboard", "get").mockReturnValue({ writeText } as unknown as Clipboard);
  const host = document.createElement("div");
  const root = createRoot(host);
  const click = async (text: string) => {
    const btn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.trim().includes(text),
    );
    expect(btn, text).toBeDefined();
    await act(async () => btn!.click());
  };
  try {
    await act(async () => root.render(<App />));
    if (scenario === "reconnect") {
      expect(host.querySelector(".code-box")?.textContent).toBe("pnpm setup:bridge");
      await click("复制设置命令");
      expect(writeText).toHaveBeenCalledWith("pnpm setup:bridge");
      const navigate = storage.addListener.mock.lastCall![0];
      await act(async () =>
        navigate({
          type: "TAB_ISSUE_NAVIGATED",
          url: "https://github.com/other/app/issues/2",
          isActive: true,
          fromTabSwitch: true,
          windowId: 99,
        }),
      );
      expect(host.textContent).not.toContain("other/app#2");
      await click("重新连接");
      expect(resolve).toHaveBeenCalledOnce();
      expect(latest).toHaveBeenCalledOnce();
      await click("仅 Issue 模式");
      expect(latest).toHaveBeenCalledTimes(2);
      expect(host.textContent).toContain("中断");
      expect(host.textContent).not.toContain("取消分析");
    } else if (scenario === "disconnect" || scenario === "trace") {
      await click("仅 Issue 模式");
      if (scenario === "disconnect") {
        expect(host.textContent).toContain("本地 Bridge 未启动");
        expect(host.textContent).toContain("重新连接");
        expect(host.textContent).not.toMatch(/network error|取消分析/);
      } else {
        expect(host.textContent).toContain("Trace ID");
        expect(host.textContent).toContain("trace-7");
        await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="复制 Trace ID"]')!.click());
        expect(writeText).toHaveBeenCalledWith("trace-7");
      }
    } else {
      await click("v2");
      await click("v1");
      expect(host.textContent).toContain("正在查看历史版本 v1");
      await click("复制 Markdown");
      expect(writeText.mock.calls[0]?.[0]).toContain("context-1");
      expect(writeText.mock.calls[0]?.[0]).not.toContain("context-2");
      await click("回到最新");
      expect(host.querySelector(".summary-text")?.textContent).toBe("summary 2");
      await act(async () =>
        host.querySelector<HTMLButtonElement>('button[title="最近分析记录"]')!.click(),
      );
      await click("删除");
      expect(await loadIssueSession(issue.key)).toBeNull();
      expect(host.querySelector(".summary-text")).toBeNull();
    }
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  { status: "running", interrupted: false }, { status: "completed", interrupted: false },
  { status: "running", interrupted: true }, { status: "completed", interrupted: true },
] as const)(
  "recovers a $status run without restarting analysis (transport error: $interrupted)",
  async ({ status, interrupted }) => {
    const { watchRunStream } = await import("../run-stream.js");
    const result = {
      ...version(1),
      runId: "same",
      agentId: "test",
      issueSnapshot: issue,
      elapsedMs: 200,
    };
    const latest = vi
      .spyOn(api, "fetchLatestRun")
      .mockResolvedValue({ found: true, runId: "same", status, result });
    const attach = vi.spyOn(api, "attachRunStream").mockImplementation(async (_, __, ___, handle) => {
      handle({ type: "result", ...result });
    });
    const onEvent = vi.fn();
    await watchRunStream({
      bridgeUrl: cfg.bridgeUrl,
      token: cfg.token,
      issueKey: issue.key,
      onEvent,
      signal: new AbortController().signal,
      start: async (handle) => {
        handle({
          type: "run_started",
          runId: "same",
          issueKey: issue.key,
          agentId: "test",
          agentLabel: "Agent",
          startedAt: 100,
        });
        if (interrupted) throw new TypeError("network error");
      },
    });
    expect(latest).toHaveBeenCalledOnce();
    expect(attach).toHaveBeenCalledTimes(status === "running" ? 1 : 0);
    expect(onEvent.mock.calls.map(([event]) => event.type)).toEqual(["run_started", "result"]);
  },
);

it("decodes CRLF events across chunks and releases the response reader", async () => {
  const chunks = ['data: {"type":"status"}\r\n\r', '\ndata: {"type":"error"}\n\n'];
  const response = new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    }),
  );
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
  const events = vi.fn();
  await api.attachRunStream(cfg.bridgeUrl, cfg.token, issue.key, events);
  expect(events.mock.calls).toEqual([[{ type: "status" }], [{ type: "error" }]]);
  expect(response.body?.locked).toBe(false);
});


it("distinguishes a dead Bridge from a rejected start request", async () => {
  const { watchRunStream, BridgeStreamError } = await import("../run-stream.js");
  const latest = vi.spyOn(api, "fetchLatestRun").mockRejectedValue(new TypeError("Failed to fetch"));
  vi.spyOn(api, "pingBridge").mockResolvedValue(false);
  const watch = (error: Error) => watchRunStream({
    ...cfg, issueKey: issue.key, runId: "trace-7", signal: new AbortController().signal,
    onEvent: vi.fn(), start: async () => { throw error; },
  });
  const unauthorized = new api.BridgeHttpError(401, "unauthorized", "token expired");
  await expect(watch(unauthorized)).rejects.toBe(unauthorized);
  expect(latest).not.toHaveBeenCalled();
  const failure = await watch(new TypeError("network error")).catch(e => e);
  expect(failure).toBeInstanceOf(BridgeStreamError);
  expect(failure).toMatchObject({ code: "bridge_unreachable", runId: "trace-7" });
  expect(latest).toHaveBeenCalledOnce();
});

it("keeps progress strip pinned outside main-scroll and shows updating label during follow-up", async () => {
  browser({ [key]: { issueSnapshot: issue, versions: [version(1)] } });
  vi.spyOn(connection, "connectBridge").mockResolvedValue({ settings: cfg, health, state: "connected" });
  vi.spyOn(api, "resolveRepo").mockResolvedValue({ status: "not_found", candidates: [] });
  vi.spyOn(api, "fetchLatestRun").mockResolvedValue({ found: false });
  let releaseStream!: () => void;
  vi.spyOn(api, "analyzeIssueStream").mockImplementation(
    (_u, _t, _r, onEvent) =>
      new Promise<void>((resolve) => {
        onEvent({
          type: "status",
          stage: "analyzing",
          message: "CLI 正在分析 Bridge 提供的上下文…",
        });
        releaseStream = resolve;
      }),
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea.composer-input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "补充说明");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("更新建议"))!;
    await act(async () => submit.click());
    const strip = host.querySelector(".progress-strip.pinned-progress");
    expect(strip).not.toBeNull();
    expect(strip?.closest(".main-scroll")).toBeNull();
    expect(strip?.textContent).toContain("CLI 正在分析 Bridge 提供的上下文…");
    expect(submit.textContent).toBe("更新中…");
    releaseStream();
  } finally {
    await act(async () => root.unmount());
  }
});

function panelFixture(data: Record<string, unknown> = {}) {
  const storage = browser(data);
  const connect = vi.spyOn(connection, "connectBridge")
    .mockResolvedValue({ settings: cfg, health, state: "connected" });
  vi.spyOn(api, "resolveRepo").mockResolvedValue({ status: "not_found", candidates: [] });
  vi.spyOn(api, "fetchLatestRun").mockResolvedValue({ found: false });
  const snapshot = vi.spyOn(api, "fetchIssueFromBridge").mockResolvedValue(issue);
  const stream = vi.spyOn(api, "analyzeIssueStream").mockImplementation(async (_, __, request, handle) => {
    handle({ type: "result", ...version(1), runId: "new", elapsedMs: 1, supplement: request.supplement ?? null });
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const mount = () => act(async () => root.render(<App />));
  const unmount = () => act(async () => root.unmount());
  const trigger = (url: string, windowId = 7) => act(async () => {
    storage.addListener.mock.lastCall![0]({ type: "SIDEPANEL_TRIGGER_ANALYZE", issueUrl: url, tabId: 1, windowId });
  });
  const click = (label: string) => act(async () => {
    const button = Array.from(host.querySelectorAll("button")).find(b => b.textContent?.trim() === label || b.title === label);
    expect(button, label).toBeDefined();
    button!.click();
  });
  return { connect, snapshot, stream, storage, host, mount, unmount, trigger, click };
}

it.each(["snapshot", "stream"] as const)("repairs a rotated token at %s and retries with the new credentials once", async stage => {
  const panel = panelFixture();
  panel.connect.mockResolvedValueOnce({ settings: cfg, health, state: "connected" })
    .mockResolvedValue({ settings: { ...cfg, token: "fresh" }, health, state: "connected" });
  panel[stage].mockRejectedValueOnce(new api.BridgeHttpError(401, "unauthorized", "expired"));
  try {
    await panel.mount();
    await panel.click("生成处理建议");
    expect(panel.connect).toHaveBeenCalledTimes(2);
    expect(panel[stage].mock.calls.map(args => args[1])).toEqual(["test", "fresh"]);
    expect(panel.host.querySelector(".summary-text")?.textContent).toBe("summary 1");
  } finally { await panel.unmount(); }
});

it("handles a page trigger only in its window, leaves Settings, and wakes an offline Bridge", async () => {
  const panel = panelFixture();
  panel.connect.mockResolvedValueOnce({ settings: cfg, health: null, state: "unreachable" });
  try {
    await panel.mount();
    await panel.click("设置");
    await panel.trigger(issue.url, 99);
    expect(panel.host.querySelector(".settings-page")).toBeTruthy();
    expect(panel.connect).toHaveBeenCalledTimes(1);
    await panel.trigger(issue.url);
    expect(panel.host.querySelector(".settings-page")).toBeNull();
    expect(panel.connect).toHaveBeenCalledTimes(2);
    expect(panel.stream).toHaveBeenCalledOnce();
    expect(panel.host.querySelector(".summary-text")).toBeTruthy();
  } finally { await panel.unmount(); }
});

it("restores each issue draft, discards its submitted draft, and clears clipboard errors on navigation", async () => {
  const second = { ...issue, key: "a/b#2", number: 2, url: "https://github.com/a/b/issues/2" };
  const panel = panelFixture({
    [key]: {issueSnapshot: issue, versions: [version(1)]},
    ["advisor:issue:" + second.key]: {issueSnapshot: second, versions: [version(2)]},
  });
  vi.spyOn(navigator, "clipboard", "get").mockReturnValue({
    writeText: vi.fn().mockRejectedValue(new Error("denied")),
  } as unknown as Clipboard);
  const input = () => panel.host.querySelector("textarea")!;
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), value);
    input().dispatchEvent(new Event("input", {bubbles: true}));
  });
  try {
    await panel.mount();
    await type("draft A");
    await panel.click("复制 Markdown");
    expect(panel.host.textContent).toContain("复制失败");
    await panel.trigger(second.url);
    expect(input().value).toBe("");
    expect(panel.host.textContent).not.toContain("复制失败");
    await type("draft B");
    await panel.trigger(issue.url);
    expect(input().value).toBe("draft A");
    await panel.click("更新建议");
    await panel.trigger(second.url);
    expect(input().value).toBe("draft B");
    await panel.trigger(issue.url);
    expect(input().value).toBe("");
  } finally { await panel.unmount(); }
});

it("detects a newly active issue when reconnecting from a non-issue tab", async () => {
  const panel = panelFixture();
  panel.connect.mockResolvedValueOnce({ settings: cfg, health: null, state: "unreachable" });
  vi.spyOn(chrome.tabs, "query").mockImplementationOnce(async () => [] as never);
  try {
    await panel.mount();
    await panel.click("重新连接");
    expect(panel.host.querySelector(".topbar-key")?.textContent).toBe(issue.key);
  } finally { await panel.unmount(); }
});

it("persists rapid step toggles in order and recovers from a failed write", async () => {
  const panel = panelFixture({ [key]: {issueSnapshot: issue, versions: [version(1)]} });
  try {
    await panel.mount();
    const step = panel.host.querySelector<HTMLButtonElement>(".step-num")!;
    await act(async () => { step.click(); step.click(); });
    expect((await loadIssueSession(issue.key))?.completedStepIds).toEqual([]);
    panel.storage.set.mockRejectedValueOnce(new Error("storage unavailable"));
    await act(async () => step.click());
    expect(panel.host.textContent).toContain("保存");
    await act(async () => step.click());
    expect((await loadIssueSession(issue.key))?.completedStepIds).toEqual(["s"]);
  } finally { await panel.unmount(); }
});

it("stops after one repair and keeps a second 401 visible as an unpaired Bridge", async () => {
  const panel = panelFixture();
  panel.snapshot.mockRejectedValue(new api.BridgeHttpError(401, "unauthorized", "expired"));
  try {
    await panel.mount();
    await panel.click("生成处理建议");
    expect(panel.connect).toHaveBeenCalledTimes(2);
    expect(panel.snapshot).toHaveBeenCalledTimes(2);
    expect(panel.host.textContent).toContain("尚未完成配对");
  } finally { await panel.unmount(); }
});

it("does not restart a cancelled analysis when re-pairing finishes", async () => {
  const panel = panelFixture();
  let finish!: () => void;
  panel.connect.mockResolvedValueOnce({ settings: cfg, health, state: "connected" })
    .mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({settings: cfg, health, state: "connected"});
    }));
  panel.stream.mockRejectedValueOnce(new api.BridgeHttpError(401, "unauthorized", "expired"));
  vi.spyOn(api, "cancelAnalysis").mockResolvedValue();
  try {
    await panel.mount();
    await panel.click("生成处理建议");
    await panel.click("取消");
    await act(async () => finish());
    expect(panel.stream).toHaveBeenCalledTimes(1);
    expect(panel.host.querySelector(".pinned-progress")).toBeNull();
  } finally { await panel.unmount(); }
});

it("uses fresh credentials to recover the accepted run after the stream disconnects", async () => {
  const panel = panelFixture();
  panel.connect.mockResolvedValueOnce({settings: cfg, health, state: "connected"})
    .mockResolvedValue({settings: {...cfg, token: "fresh"}, health, state: "connected"});
  panel.stream.mockImplementationOnce(async (_, __, ___, handle) => {
    handle({type: "run_started", issueKey: issue.key, runId: "accepted", agentId: "test", agentLabel: "Test"});
    throw new TypeError("network");
  });
  vi.spyOn(api, "pingBridge").mockResolvedValue(false);
  vi.mocked(api.fetchLatestRun).mockImplementation(async (_, token) => token === "fresh"
    ? {found: true, runId: "accepted", status: "completed", result: {
      ...version(1), supplement: null, runId: "accepted", issueSnapshot: issue, elapsedMs: 10,
    }} : {found: false});
  try {
    await panel.mount();
    await panel.click("生成处理建议");
    expect(panel.stream).toHaveBeenCalledOnce();
    expect(panel.host.querySelector(".summary-text")?.textContent).toBe("summary 1");
  } finally { await panel.unmount(); }
});

it("cancels the clone for its original repo after switching issues", async () => {
  const other = {...issue, owner: "c", repo: "d", key: "c/d#2", url: "https://github.com/c/d/issues/2", number: 2};
  const panel = panelFixture({["advisor:issue:" + other.key]: {issueSnapshot: other, versions: [version(1)]}});
  panel.stream.mockImplementationOnce(async (_, __, ___, handle) => {
    handle({type: "error", code: "repo_not_found", message: "missing"});
  });
  vi.spyOn(api, "cloneRepoStream").mockImplementation(async (_, __, ___, ____, signal) => {
    await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve()));
    throw new DOMException("Aborted", "AbortError");
  });
  const cancel = vi.spyOn(api, "cancelRepoClone").mockResolvedValue();
  try {
    await panel.mount();
    await panel.click("生成处理建议");
    await panel.click("一键浅克隆并分析");
    await panel.trigger(other.url);
    expect(panel.host.querySelector(".topbar-key")?.textContent).toBe(other.key);
    expect(panel.host.querySelector(".state-card")?.textContent).toContain("a/b");
    await panel.click("取消克隆");
    expect(cancel).toHaveBeenCalledWith(cfg.bridgeUrl, cfg.token, {owner: "a", repo: "b"});
    expect(panel.stream).toHaveBeenCalledOnce();
  } finally { await panel.unmount(); }
});

it("repairs an expired token returned by stream recovery after an interrupted response", async () => {
  const panel = panelFixture();
  panel.connect.mockResolvedValueOnce({settings: cfg, health, state: "connected"})
    .mockResolvedValue({settings: {...cfg, token: "fresh"}, health, state: "connected"});
  panel.stream.mockRejectedValueOnce(new TypeError("connection reset"));
  vi.mocked(api.fetchLatestRun).mockResolvedValueOnce({found: false})
    .mockRejectedValueOnce(new api.BridgeHttpError(401, "unauthorized", "expired"));
  vi.spyOn(api, "pingBridge").mockResolvedValue(true);
  try {
    await panel.mount();
    await panel.click("生成处理建议");
    expect(panel.stream.mock.calls.map(call => call[1])).toEqual(["test", "fresh"]);
    expect(panel.host.querySelector(".summary-text")).toBeTruthy();
  } finally { await panel.unmount(); }
});

it("preserves expanded step details across Settings and closes the version menu", async () => {
  const v = version(1);
  const panel = panelFixture({ [key]: {issueSnapshot: issue, versions: [{
    ...v, result: {...v.result, steps: [{...v.result.steps[0], change: "modified", previousText: "Before"}]},
  }]} });
  try {
    await panel.mount();
    await panel.click("查看调整前原文");
    await panel.click("v1");
    await panel.click("设置");
    await panel.click("返回分析");
    expect(panel.host.querySelector(".diff-prev-box")?.textContent).toBe("Before");
    expect(panel.host.querySelector(".menu-popover")).toBeNull();
  } finally { await panel.unmount(); }
});

it("restarts the copy feedback timer on repeated copy and clears it on unmount", async () => {
  const panel = panelFixture({[key]: {issueSnapshot: issue, versions: [version(1)]}});
  vi.spyOn(navigator, "clipboard", "get").mockReturnValue({
    writeText: vi.fn().mockResolvedValue(undefined),
  } as unknown as Clipboard);
  vi.useFakeTimers();
  try {
    await panel.mount();
    await panel.click("复制 Markdown");
    await act(async () => vi.advanceTimersByTime(1000));
    await panel.click("已复制");
    await act(async () => vi.advanceTimersByTime(1000));
    expect(panel.host.querySelector(".handoff-bar")?.textContent).toContain("已复制");
    await panel.unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("does not hide a forbidden issue request behind DOM fallback or re-pairing", async () => {
  const panel = panelFixture();
  panel.snapshot.mockRejectedValue(new api.BridgeHttpError(403, "forbidden", "Bridge rejected this origin"));
  try {
    await panel.mount();
    await panel.click("生成处理建议");
    expect(panel.stream).not.toHaveBeenCalled();
    expect(panel.connect).toHaveBeenCalledTimes(1);
    expect(panel.host.textContent).toContain("Bridge rejected this origin");
  } finally { await panel.unmount(); }
});
