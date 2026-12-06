import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeHealth } from "@issue-advisor/shared";
import { App } from "../../entrypoints/sidepanel/App.js";
import * as api from "../bridge-api.js";
import * as connection from "../auto-connect.js";

const cfg = { bridgeUrl: "http://127.0.0.1:4319", token: "test", preferredLocalPaths: {} };
const issue = {
  key: "org/repo#1",
  owner: "org",
  repo: "repo",
  number: 1,
  url: "https://github.com/org/repo/issues/1",
  title: "UI/UX regression issue",
  body: "Body text",
  labels: [],
  comments: [],
  source: "gh" as const,
  truncated: false,
  capturedAt: "2026-12-06T00:00:00Z",
};
const health: BridgeHealth = {
  ok: true,
  version: "0.1.0",
  selectedAgentId: "codex-cli",
  configPath: "/tmp/config.json",
  logPath: "/tmp/bridge.jsonl",
  ghAvailable: true,
  scanRoots: [],
  repoOverrides: {},
  agentSessionOptions: {},
  agents: [
    {
      id: "codex-cli",
      label: "Codex（CLI 直连）",
      transport: "cli",
      available: true,
      readOnlyVerified: true,
      readOnlyNote: "只读沙盒模式",
      commandPreview: "codex exec",
    },
  ],
};

function stubBrowser(data: Record<string, unknown> = {}) {
  const storage = {
    get: async (k: string | null) => (k ? { [k]: data[k] } : { ...data }),
    set: vi.fn(async (v: object) => Object.assign(data, v)),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const k of [keys].flat()) delete data[k];
    }),
  };
  vi.stubGlobal("chrome", {
    windows: { getCurrent: async () => ({ id: 1 }) },
    tabs: { query: async () => [{ id: 1, url: issue.url }] },
    storage: { local: storage, session: { get: async () => ({}) } },
    runtime: { onMessage: { addListener() {}, removeListener() {} } },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows a loading card and connecting status label during cold start before Bridge responds", async () => {
  stubBrowser();
  let resolveConnect!: (value: Awaited<ReturnType<typeof connection.connectBridge>>) => void;
  vi.spyOn(connection, "connectBridge").mockImplementation(
    () => new Promise((resolve) => { resolveConnect = resolve; }),
  );
  vi.spyOn(api, "resolveRepo").mockResolvedValue({ status: "not_found", candidates: [] });
  vi.spyOn(api, "fetchLatestRun").mockResolvedValue({ found: false });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    const dot = host.querySelector(".status-dot");
    expect(dot?.getAttribute("role")).toBe("img");
    expect(dot?.getAttribute("aria-label")).toContain("正在连接");
    expect(host.querySelector(".main-scroll .state-card")?.textContent).toContain("正在连接");
    const settingsBtn = host.querySelector<HTMLButtonElement>('button[aria-label="设置"]');
    expect(settingsBtn?.disabled).toBe(true);

    await act(async () => resolveConnect({ settings: cfg, health, state: "connected" }));
    expect(dot?.getAttribute("aria-label")).toContain("Codex");
    expect(host.querySelector(".state-card")?.textContent).toContain("Codex");
    expect(host.querySelector(".state-card")?.textContent).not.toContain("codex-cli");
    expect(settingsBtn?.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it("surfaces agent_not_found with Settings CTA, Trace ID copy feedback, and dismissible actionError", async () => {
  stubBrowser();
  vi.spyOn(connection, "connectBridge").mockResolvedValue({ settings: cfg, health, state: "connected" });
  vi.spyOn(api, "resolveRepo").mockResolvedValue({ status: "not_found", candidates: [] });
  vi.spyOn(api, "fetchLatestRun").mockResolvedValue({ found: false });
  vi.spyOn(api, "fetchIssueFromBridge").mockResolvedValue(issue);
  vi.spyOn(api, "probeAgentOptions").mockResolvedValue({
    agentId: "codex-cli",
    options: [],
    readOnlyModes: [],
    cliModelSuggestions: [],
  });
  vi.spyOn(api, "analyzeIssueStream").mockImplementation(async (_u, _t, _r, onEvent) => {
    onEvent({ type: "error", code: "agent_not_found", message: "missing binary", runId: "trace-404" });
  });
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
  vi.spyOn(navigator, "clipboard", "get").mockReturnValue({ writeText } as unknown as Clipboard);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    const analyzeBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("生成处理建议"))!;
    await act(async () => analyzeBtn.click());

    expect(host.querySelector(".state-title")?.textContent).toContain("未找到所选 Agent");
    const traceBtn = host.querySelector<HTMLButtonElement>('button[aria-label="复制 Trace ID"]')!;
    await act(async () => traceBtn.click());
    expect(traceBtn.textContent).toContain("已复制");

    // Second click fails clipboard -> dismissible alert banner
    await act(async () => traceBtn.click());
    const alertBanner = host.querySelector<HTMLElement>('.warning-banner[role="alert"]');
    expect(alertBanner?.textContent).toContain("复制失败");
    const closeBtn = alertBanner?.querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]');
    expect(closeBtn).toBeTruthy();
    await act(async () => closeBtn!.click());
    expect(host.querySelector('.warning-banner[role="alert"]')).toBeNull();

    const goSettings = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("前往设置"))!;
    expect(goSettings).toBeDefined();
    await act(async () => goSettings.click());
    expect(host.querySelector(".settings-page")).toBeTruthy();
    expect(host.querySelector('button[aria-label="返回分析"]')?.getAttribute("aria-pressed")).toBe("true");
  } finally {
    await act(async () => root.unmount());
  }
});

it("disables follow-up question prefill when Bridge is disconnected, adds step ARIA, and hides code-preview hint in issue-only mode", async () => {
  const sessionKey = `advisor:issue:${issue.key}`;
  stubBrowser({
    [sessionKey]: {
      issueSnapshot: issue,
      acpSessionId: null,
      completedStepIds: [],
      versions: [
        {
          version: 1,
          runId: "r1",
          supplement: null,
          createdAt: "2026-12-06T00:00:00Z",
          agentId: "codex-cli",
          repoContext: { mode: "issue_only", owner: "org", repo: "repo" },
          result: {
            summary: "Cached summary",
            steps: [{ id: "s1", text: "Do step one", codeRefs: [] }],
            removedSteps: [],
            openQuestions: [{ id: "q1", question: "Which runtime?", whyItMatters: "Matters", status: "open" }],
            referencedFiles: [],
            changeNote: null,
          },
        },
      ],
    },
  });
  vi.spyOn(connection, "connectBridge").mockResolvedValue({ settings: cfg, health: null, state: "unreachable" });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    const prefillBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("补充这条"))!;
    expect(prefillBtn.disabled).toBe(true);
    expect(host.textContent).not.toContain("点击代码行就地预览");

    const stepBtn = host.querySelector<HTMLButtonElement>(".step-num")!;
    expect(stepBtn.getAttribute("aria-pressed")).toBe("false");
    expect(stepBtn.getAttribute("aria-label")).toContain("第 1 步");
    await act(async () => stepBtn.click());
    expect(stepBtn.getAttribute("aria-pressed")).toBe("true");
  } finally {
    await act(async () => root.unmount());
  }
});

it("locks TopBar navigation while SettingsView is saving", async () => {
  stubBrowser();
  vi.spyOn(connection, "connectBridge").mockResolvedValue({ settings: cfg, health, state: "connected" });
  vi.spyOn(api, "resolveRepo").mockResolvedValue({ status: "not_found", candidates: [] });
  vi.spyOn(api, "fetchLatestRun").mockResolvedValue({ found: false });
  let finishSave!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    if (String(url).endsWith("/probe")) {
      return Promise.resolve(Response.json({ agentId: "codex-cli", options: [], readOnlyModes: [], cliModelSuggestions: [] }));
    }
    return new Promise<Response>((resolve) => { finishSave = resolve; });
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    const settingsBtn = host.querySelector<HTMLButtonElement>('button[aria-label="设置"]')!;
    await act(async () => settingsBtn.click());
    const details = host.querySelector("#bridge-url")!.closest("details")!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });

    const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => submit.click());

    const activeSettingsBtn = host.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')!;
    const historyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="最近分析记录"]')!;
    expect(activeSettingsBtn.disabled).toBe(true);
    expect(historyBtn.disabled).toBe(true);

    await act(async () => finishSave(Response.json(health)));
    expect(activeSettingsBtn.disabled).toBe(false);
    expect(historyBtn.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
