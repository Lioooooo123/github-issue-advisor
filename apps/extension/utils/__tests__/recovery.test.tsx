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
