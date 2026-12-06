import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  LARGE_REPO_WARNING_KB,
  formatAnalysisAsMarkdown,
  formatClarificationComment,
  formatCodingAgentPrompt,
  parseGitHubIssueUrl,
  type AnalysisResult,
  type AnalyzeErrorCode,
  type AnalyzeSseEvent,
  type BridgeHealth,
  type CodeRef,
  type IssueSession,
  type IssueSnapshot,
  type PresearchCandidate,
  type RepoContext,
  type RepoResolveResponse,
} from "@issue-advisor/shared";
import {
  BridgeHttpError,
  analyzeIssueStream,
  cancelAnalysis,
  cancelRepoClone,
  cloneRepoStream,
  fetchIssueFromBridge,
  fetchLatestRun,
  resolveRepo,
} from "../../utils/bridge-api.js";
import { BridgeStreamError, watchRunStream } from "../../utils/run-stream.js";
import { connectBridge } from "../../utils/auto-connect.js";
import { extractIssueFromTabDom } from "../../utils/dom-extractor.js";
import { InlineMarkdown } from "../../utils/inline-markdown.js";
import {
  clearIssueSession,
  consumePendingAction,
  listRecentIssueSessions,
  loadIssueSession,
  loadSettings,
  saveIssueSession,
  saveSettings,
  type ExtensionSettings,
  type RecentIssueSummary,
} from "../../utils/storage.js";
import { SettingsView } from "./SettingsView.js";
import {
  IconAlert,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconComment,
  IconCopy,
  IconExternalLink,
  IconFileCode,
  IconGear,
  IconGitBranch,
  IconHistory,
  IconIssueOpened,
  IconKebab,
  IconReply,
  IconRepo,
  IconSparkle,
  IconSync,
} from "./icons.js";

type BridgeConnectionState = "checking" | "connected" | "unreachable" | "unpaired" | "health_error";

interface UiErrorState {
  runId?: string;
  code: AnalyzeErrorCode | "repo_needs_clone";
  message: string;
  hint?: string;
}

interface ActiveProgressState {
  runId: string | null;
  stageMessage: string;
  currentFile?: string;
  filesReadCount: number;
  readFiles: string[];
  candidates: PresearchCandidate[];
  startedAt: number;
}

interface RunAnalysisOptions {
  url: string;
  tabId: number | null;
  cfg: ExtensionSettings;
  existingSession: IssueSession | null;
  supplement: string | null;
  repoModePreference?: "auto" | "issue_only";
  selectedLocalPath?: string;
  forceFreshSnapshot?: boolean;
}

function mergeRunResultIntoSession(
  existing: IssueSession | null,
  payload: {
    runId: string;
    issueSnapshot: IssueSnapshot;
    result: AnalysisResult;
    repoContext: RepoContext;
    acpSessionId: string | null;
    agentId: string;
    supplement: string | null;
  },
): { session: IssueSession; changed: boolean } {
  // B1: Deduplicate strictly by runId
  if (existing?.versions.some((v) => v.runId && v.runId === payload.runId)) {
    return { session: existing, changed: false };
  }

  // B1: Consistent semantics: supplement === null always represents an initial/fresh v1 run;
  // supplement !== null appends a follow-up version onto existing versions.
  const baseVersions = payload.supplement && existing ? existing.versions : [];
  const nextSession: IssueSession = {
    issueSnapshot: payload.supplement && existing ? existing.issueSnapshot : payload.issueSnapshot,
    acpSessionId: payload.acpSessionId,
    completedStepIds: payload.supplement
      ? existing?.completedStepIds?.filter((id) =>
          payload.result.steps.some((step) => step.id === id && step.change !== "modified"))
      : [],
    versions: [
      ...baseVersions,
      {
        version: baseVersions.length + 1,
        runId: payload.runId,
        supplement: payload.supplement,
        result: payload.result,
        repoContext: payload.repoContext,
        createdAt: new Date().toISOString(),
        agentId: payload.agentId,
      },
    ],
  };
  return { session: nextSession, changed: true };
}

export const App: React.FC = () => {
  const [settings, setSettings] = useState<ExtensionSettings | null>(null);
  const [connState, setConnState] = useState<BridgeConnectionState>("checking");
  const [health, setHealth] = useState<BridgeHealth | null>(null);
  const [view, setView] = useState<"main" | "settings">("main");

  const [activeTabId, setActiveTabId] = useState<number | null>(null);
  const [activeUrl, setActiveUrl] = useState<string>("");
  const [navSwitchPrompt, setNavSwitchPrompt] = useState<{
    url: string;
    issueKey: string;
    tabId?: number;
  } | null>(null);

  const [session, setSession] = useState<IssueSession | null>(null);
  const [viewingVersionIdx, setViewingVersionIdx] = useState<number>(-1);
  const [repoInfo, setRepoInfo] = useState<RepoResolveResponse | null>(null);

  const [contextExpanded, setContextExpanded] = useState(false);
  const [resolvedExpanded, setResolvedExpanded] = useState(false);
  const [expandedPrevSteps, setExpandedPrevSteps] = useState<Record<string, boolean>>({});
  const [openSnippets, setOpenSnippets] = useState<Record<string, CodeRef | null>>({});
  const [versionMenuOpen, setVersionMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [restoringInitialIssue, setRestoringInitialIssue] = useState(true);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const [recentIssues, setRecentIssues] = useState<RecentIssueSummary[]>([]);

  const [progress, setProgress] = useState<ActiveProgressState | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [cloning, setCloning] = useState<{ line: string; controller: AbortController } | null>(
    null,
  );
  const [uiError, setUiError] = useState<UiErrorState | null>(null);

  const [supplementText, setSupplementText] = useState("");
  const [composerFocused, setComposerFocused] = useState(false);
  const [copiedMode, setCopiedMode] = useState<"markdown" | "agent" | "clarify" | null>(null);
  const [copiedCmdFlag, setCopiedCmdFlag] = useState(false);

  const windowId = useRef<number | undefined>(undefined);
  const [copyError, setCopyError] = useState("");
  const mainScrollRef = useRef<HTMLElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const currentIssueKeyRef = useRef<string | null>(null);
  const progressRef = useRef<ActiveProgressState | null>(null);
  const runTokenRef = useRef(0);
  const activeStreamAbortRef = useRef<AbortController | null>(null);
  const lastRequestRef = useRef<RunAnalysisOptions | null>(null);

  progressRef.current = progress;

  const parsedIssue = useMemo(() => parseGitHubIssueUrl(activeUrl), [activeUrl]);
  const latestVersionIdx = (session?.versions.length ?? 0) - 1;
  const effectiveVersionIdx = viewingVersionIdx >= 0 && viewingVersionIdx <= latestVersionIdx
    ? viewingVersionIdx : latestVersionIdx;
  const version = session?.versions[effectiveVersionIdx];
  const currentVersion = version?.result && version.repoContext ? version : null;
  const startedAt = progress?.startedAt;

  // Live timer while analyzing
  useEffect(() => {
    if (startedAt === undefined) {
      setElapsedSec(0);
      return;
    }
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);

  // Detach client stream on unmount (without cancelling bridge execution)
  useEffect(() => {
    return () => {
      activeStreamAbortRef.current?.abort();
    };
  }, []);

  // Close open popovers on outside click or Escape
  useEffect(() => {
    if (!versionMenuOpen && !moreMenuOpen && !historyMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest(".menu-wrap")) {
        setVersionMenuOpen(false);
        setMoreMenuOpen(false);
        setHistoryMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setVersionMenuOpen(false);
        setMoreMenuOpen(false);
        setHistoryMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [historyMenuOpen, moreMenuOpen, versionMenuOpen]);

  const checkBridge = useCallback(async (cfg: ExtensionSettings) => {
    setConnState("checking");
    const connection = await connectBridge(cfg);
    setConnState(connection.state);
    setSettings(connection.settings);
    setHealth(connection.health);
    return connection;
  }, []);

  // Query active tab directly in currentWindow (avoids lastFocusedWindow DevTools focus pitfall)
  const queryActiveTab = useCallback(async (): Promise<{ tabId: number | null; url: string }> => {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs[0];
      return { tabId: tab?.id ?? null, url: tab?.url ?? "" };
    } catch {
      return { tabId: null, url: "" };
    }
  }, []);

  const fetchIssueSnapshot = useCallback(
    async (
      url: string,
      tabId: number | null,
      cfg: ExtensionSettings,
    ): Promise<IssueSnapshot> => {
      const parsed = parseGitHubIssueUrl(url);
      if (!parsed) throw new Error("当前页面不是 GitHub Issue");

      try {
        return await fetchIssueFromBridge(cfg.bridgeUrl, cfg.token, {
          owner: parsed.owner,
          repo: parsed.repo,
          number: parsed.number,
        });
      } catch {
        if (tabId !== null) {
          const domSnap = await extractIssueFromTabDom(tabId, url);
          if (domSnap) return domSnap;
        }
        throw new Error("无法通过 gh CLI、GitHub API 或页面 DOM 读取该 Issue 内容");
      }
    },
    [],
  );

  const createStreamEventHandler = useCallback(
    (params: {
      token: number;
      issueKey: string;
      owner: string;
      repo: string;
      cfg: ExtensionSettings;
      fallbackIssueSnapshot: IssueSnapshot | null;
      existingSession: IssueSession | null;
      supplement: string | null;
    }) => {
      return (event: AnalyzeSseEvent, recoveredSnapshot?: IssueSnapshot) => {
        const isStillCurrent =
          runTokenRef.current === params.token && currentIssueKeyRef.current === params.issueKey;

        if (event.type === "run_started") {
          if (!isStillCurrent) return;
          setProgress((prev) =>
            prev
              ? { ...prev, startedAt: event.startedAt ?? prev.startedAt, runId: event.runId, stageMessage: `已启动 ${event.agentLabel}` }
              : {
                  runId: event.runId,
                  stageMessage: `已启动 ${event.agentLabel}`,
                  filesReadCount: 0,
                  readFiles: [],
                  candidates: [],
                  startedAt: event.startedAt ?? Date.now(),
                },
          );
        } else if (event.type === "status") {
          if (!isStillCurrent) return;
          setProgress((prev) => (prev ? { ...prev, stageMessage: event.message } : prev));
        } else if (event.type === "presearch") {
          if (!isStillCurrent) return;
          setProgress((prev) => (prev ? { ...prev, candidates: event.candidates } : prev));
        } else if (event.type === "tool_activity") {
          if (!isStillCurrent) return;
          setProgress((prev) => {
            if (!prev) return prev;
            const nextFiles =
              event.filePath && !prev.readFiles.includes(event.filePath)
                ? [...prev.readFiles, event.filePath].slice(-12)
                : prev.readFiles;
            return {
              ...prev,
              stageMessage: event.filePath ? `正在读 ${event.filePath}` : event.title,
              currentFile: event.filePath ?? prev.currentFile,
              filesReadCount: event.filesReadCount,
              readFiles: nextFiles,
            };
          });
        } else if (event.type === "result") {
          // Always persist result to storage even if user navigated away (M3),
          // then update React state ONLY if still viewing the same issue & stream token.
          void (async () => {
            const latestStored = await loadIssueSession(params.issueKey);
            let snapshot = recoveredSnapshot ?? params.fallbackIssueSnapshot ?? latestStored?.issueSnapshot ?? null;
            if (!snapshot) {
              const latest = await fetchLatestRun(
                params.cfg.bridgeUrl,
                params.cfg.token,
                params.issueKey,
              ).catch(() => null);
              snapshot = latest?.result?.issueSnapshot ?? null;
            }
            if (!snapshot) throw new Error("无法恢复本次分析的 Issue 信息，请重试。");

            const resolvedSupplement =
              event.supplement !== undefined ? event.supplement : params.supplement;
            const merged = mergeRunResultIntoSession(latestStored ?? params.existingSession, {
              runId: event.runId,
              issueSnapshot: snapshot,
              result: event.result,
              repoContext: event.repoContext,
              acpSessionId: event.acpSessionId,
              agentId: event.agentId,
              supplement: resolvedSupplement,
            });
            if (merged.changed) {
              await saveIssueSession(merged.session);
            }

            if (
              runTokenRef.current === params.token &&
              currentIssueKeyRef.current === params.issueKey
            ) {
              setSession(merged.session);
              setViewingVersionIdx(merged.session.versions.length - 1);
              setProgress(null);
              if (resolvedSupplement) {
                setSupplementText("");
                mainScrollRef.current?.scrollTo?.({ top: 0, behavior: "smooth" });
              }
            }
          })().catch(error => {
            if (runTokenRef.current !== params.token || currentIssueKeyRef.current !== params.issueKey) return;
            setProgress(null);
            setUiError({ code: "internal_error", message: String(error), runId: event.runId });
          });
        } else if (event.type === "error") {
          if (!isStillCurrent) return;
          setProgress(null);
          if (event.code === "repo_not_found") {
            setUiError({
              code: "repo_needs_clone",
              message: event.message,
              hint: event.hint,
              runId: event.runId ?? progressRef.current?.runId ?? undefined,
            });
            resolveRepo(params.cfg.bridgeUrl, params.cfg.token, {
              owner: params.owner,
              repo: params.repo,
            })
              .then((res) => {
                if (currentIssueKeyRef.current === params.issueKey) setRepoInfo(res);
              })
              .catch(() => {});
          } else if (event.code !== "analysis_cancelled") {
            setUiError({
              code: event.code,
              message: event.message,
              hint: event.hint,
              runId: event.runId ?? progressRef.current?.runId ?? undefined,
            });
          }
        }
      };
    },
    [],
  );

  const handleStreamFailure = useCallback((error: unknown) => {
    setProgress(null);
    if (error instanceof BridgeStreamError && error.code === "bridge_unreachable") {
      setConnState("unreachable");
      setHealth(null);
      setUiError(null);
    } else if (error instanceof BridgeHttpError && error.status === 401) {
      setConnState("unpaired");
      setUiError({ code: "unauthorized", message: "Bridge 配对 Token 失效，请重新配置。" });
    } else {
      setUiError({
        code: error instanceof BridgeStreamError ? error.code : "internal_error",
        message: error instanceof Error ? error.message : String(error),
        runId: error instanceof BridgeStreamError ? error.runId : progressRef.current?.runId ?? undefined,
      });
    }
  }, []);

  const attachToRunningStream = useCallback(
    async (params: {
      issueKey: string;
      owner: string;
      repo: string;
      cfg: ExtensionSettings;
      existingSession: IssueSession | null;
      runId?: string;
    }) => {
      activeStreamAbortRef.current?.abort();
      const abortController = new AbortController();
      activeStreamAbortRef.current = abortController;
      const myToken = ++runTokenRef.current;

      setUiError(null);
      setProgress({
        runId: params.runId ?? null,
        stageMessage: "已重新连接到进行中的分析...",
        filesReadCount: 0,
        readFiles: [],
        candidates: [],
        startedAt: Date.now(),
      });

      const onEvent = createStreamEventHandler({
        token: myToken,
        issueKey: params.issueKey,
        owner: params.owner,
        repo: params.repo,
        cfg: params.cfg,
        fallbackIssueSnapshot: params.existingSession?.issueSnapshot ?? null,
        existingSession: params.existingSession,
        supplement: null,
      });

      try {
        await watchRunStream({
          bridgeUrl: params.cfg.bridgeUrl, token: params.cfg.token, issueKey: params.issueKey,
          signal: abortController.signal, runId: params.runId, onEvent,
        });
      } catch (error) {
        if (runTokenRef.current !== myToken || abortController.signal.aborted) return;
        handleStreamFailure(error);
      }
    },
    [createStreamEventHandler, handleStreamFailure],
  );

  const loadOrRecoverIssue = useCallback(
    async (
      url: string,
      cfg: ExtensionSettings,
      currentHealth: BridgeHealth | null,
    ): Promise<{ session: IssueSession | null; isRunning: boolean }> => {
      // Detach any stream belonging to a previous issue (M2/M3)
      activeStreamAbortRef.current?.abort();
      runTokenRef.current++;

      const parsed = parseGitHubIssueUrl(url);
      setActiveUrl(url);
      setNavSwitchPrompt(null);
      setUiError(null);
      setProgress(null);
      setRepoInfo(null);
      setExpandedPrevSteps({});
      setOpenSnippets({});
      setContextExpanded(false);
      setVersionMenuOpen(false);
      setMoreMenuOpen(false);
      setHistoryMenuOpen(false);

      if (!parsed) {
        currentIssueKeyRef.current = null;
        setSession(null);
        setViewingVersionIdx(-1);
        return { session: null, isRunning: false };
      }

      currentIssueKeyRef.current = parsed.key;
      let loaded = await loadIssueSession(parsed.key);
      if (currentIssueKeyRef.current !== parsed.key) return {session: null, isRunning: false};
      setSession(loaded);
      setViewingVersionIdx(loaded ? loaded.versions.length - 1 : -1);

      let isRunning = false;

      if (currentHealth) {
        resolveRepo(cfg.bridgeUrl, cfg.token, { owner: parsed.owner, repo: parsed.repo })
          .then((res) => {
            if (currentIssueKeyRef.current === parsed.key) setRepoInfo(res);
          })
          .catch(() => {});

        // B1: Recover completed or still-running runs even when `loaded` is null!
        try {
          const latest = await fetchLatestRun(cfg.bridgeUrl, cfg.token, parsed.key);
          if (currentIssueKeyRef.current !== parsed.key) {
            return { session: loaded, isRunning: false };
          }
          if (latest.found && latest.status === "completed" && latest.result) {
            const merged = mergeRunResultIntoSession(loaded, latest.result);
            if (merged.changed) {
              await saveIssueSession(merged.session);
            }
            loaded = merged.session;
            setSession(loaded);
            setViewingVersionIdx(loaded.versions.length - 1);
          } else if (latest.found && latest.status === "running") {
            isRunning = true;
            void attachToRunningStream({
              issueKey: parsed.key,
              owner: parsed.owner,
              repo: parsed.repo,
              cfg,
              existingSession: loaded,
              runId: latest.runId,
            });
          }
        } catch {
          // ignore recovery failures
        }
      }

      return { session: loaded, isRunning };
    },
    [attachToRunningStream],
  );

  const runAnalysis = useCallback(
    async (opts: RunAnalysisOptions) => {
      const parsed = parseGitHubIssueUrl(opts.url);
      if (!parsed) return;

      // H3: Remember exact request arguments so "Retry" never wipes follow-up history
      lastRequestRef.current = opts;

      // M2: Abort any prior client SSE fetch and allocate a fresh stream token
      activeStreamAbortRef.current?.abort();
      const streamAbort = new AbortController();
      activeStreamAbortRef.current = streamAbort;
      const myToken = ++runTokenRef.current;

      setUiError(null);
      setProgress({
        runId: null,
        stageMessage: "正在读取 Issue 内容...",
        filesReadCount: 0,
        readFiles: [],
        candidates: [],
        startedAt: Date.now(),
      });

      try {
        let issueSnapshot: IssueSnapshot;
        if (opts.supplement && opts.existingSession && !opts.forceFreshSnapshot) {
          issueSnapshot = opts.existingSession.issueSnapshot;
        } else {
          issueSnapshot = await fetchIssueSnapshot(opts.url, opts.tabId, opts.cfg);
        }

        if (streamAbort.signal.aborted || runTokenRef.current !== myToken) return;

        const repoSlug = `${parsed.owner}/${parsed.repo}`.toLowerCase();
        const chosenLocalPath =
          opts.selectedLocalPath ?? opts.cfg.preferredLocalPaths[repoSlug];

        const previousVersions =
          opts.supplement && opts.existingSession ? opts.existingSession.versions : [];
        const previousResult: AnalysisResult | null =
          previousVersions.length > 0
            ? previousVersions[previousVersions.length - 1]!.result
            : null;
        const previousSupplements = previousVersions
          .map((v) => v.supplement)
          .filter((s): s is string => Boolean(s));

        const onEvent = createStreamEventHandler({
          token: myToken,
          issueKey: parsed.key,
          owner: parsed.owner,
          repo: parsed.repo,
          cfg: opts.cfg,
          fallbackIssueSnapshot: issueSnapshot,
          existingSession: opts.existingSession,
          supplement: opts.supplement,
        });

        await watchRunStream({
          bridgeUrl: opts.cfg.bridgeUrl, token: opts.cfg.token, issueKey: parsed.key,
          signal: streamAbort.signal, onEvent,
          start: handle => analyzeIssueStream(opts.cfg.bridgeUrl, opts.cfg.token, {
            issueSnapshot, supplement: opts.supplement, previousSupplements, previousResult,
            selectedLocalPath: chosenLocalPath,
            repoModePreference: opts.repoModePreference ?? "auto",
          }, handle, streamAbort.signal),
        });
      } catch (err) {
        if (streamAbort.signal.aborted || runTokenRef.current !== myToken) return;
        handleStreamFailure(err);
      }
    },
    [createStreamEventHandler, fetchIssueSnapshot, handleStreamFailure],
  );

  // Initial mount: load settings, check bridge, read active tab & consume pending action
  useEffect(() => {
    let mounted = true;
    void (async () => {
      windowId.current = (await chrome.windows?.getCurrent?.().catch(() => undefined))?.id;
      const saved = await loadSettings();
      if (!mounted) return;
      const { settings: cfg, health: h } = await checkBridge(saved);
      if (!mounted) return;

      const tab = await queryActiveTab();
      if (!mounted) return;
      setActiveTabId(tab.tabId);

      const pending = await consumePendingAction(tab.tabId ?? undefined);
      const targetUrl = pending?.issueUrl || tab.url;
      const { session: loaded, isRunning } = await loadOrRecoverIssue(targetUrl, cfg, h);

      if (mounted && pending?.autoAnalyze && h && !isRunning && parseGitHubIssueUrl(targetUrl)) {
        if (!loaded || loaded.versions.length === 0) {
          void runAnalysis({
            url: targetUrl,
            tabId: pending.tabId ?? tab.tabId,
            cfg,
            existingSession: loaded,
            supplement: null,
          });
        }
      }
    })().finally(() => {
      if (mounted) setRestoringInitialIssue(false);
    });

    return () => {
      mounted = false;
    };
  }, [checkBridge, loadOrRecoverIssue, queryActiveTab, runAnalysis]);

  // Listen to messages from background (button click while panel already open & same-tab navigation)
  useEffect(() => {
    const listener = (msg: unknown) => {
      if (!msg || typeof msg !== "object") return;
      const m = msg as Record<string, unknown>;

      if (m.type === "SIDEPANEL_TRIGGER_ANALYZE" && typeof m.issueUrl === "string" && settings) {
        // M7: Immediately clear pendingAction so a later remount won't double-trigger
        void consumePendingAction();
        const parsed = parseGitHubIssueUrl(m.issueUrl);
        // M7: Ignore duplicate clicks when this exact issue is already running
        if (parsed && parsed.key === currentIssueKeyRef.current && progressRef.current) {
          return;
        }
        const tId = typeof m.tabId === "number" ? m.tabId : activeTabId;
        setActiveTabId(tId);
        void loadOrRecoverIssue(m.issueUrl, settings, health).then(({ session: loaded, isRunning }) => {
          if (health && !isRunning && (!loaded || loaded.versions.length === 0)) {
            void runAnalysis({
              url: m.issueUrl as string,
              tabId: tId,
              cfg: settings,
              existingSession: loaded,
              supplement: null,
            });
          }
        });
      }

      if (m.type === "TAB_ISSUE_NAVIGATED" && typeof m.url === "string" && m.isActive) {
        if (windowId.current !== undefined && typeof m.windowId === "number" && windowId.current !== m.windowId) return;
        const fromTabSwitch = Boolean(m.fromTabSwitch);
        const targetTabId = typeof m.tabId === "number" ? m.tabId : undefined;
        if (!fromTabSwitch && activeTabId !== null && targetTabId !== activeTabId) return;
        const nextParsed = parseGitHubIssueUrl(m.url);
        if (nextParsed && nextParsed.key !== currentIssueKeyRef.current) {
          setNavSwitchPrompt({ url: m.url, issueKey: nextParsed.key, tabId: targetTabId });
        }
      }
    };

    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [activeTabId, health, loadOrRecoverIssue, runAnalysis, settings]);

  const reconnect = async () => {
    if (!settings) return;
    const key = currentIssueKeyRef.current;
    const connection = await checkBridge(settings);
    if (key && key === currentIssueKeyRef.current && connection.health) {
      await loadOrRecoverIssue(activeUrl, connection.settings, connection.health);
    }
  };

  const handleRetryLast = (overrides?: Partial<RunAnalysisOptions>) => {
    if (!settings) return;
    const base = lastRequestRef.current;
    if (base && parseGitHubIssueUrl(base.url)?.key === parsedIssue?.key) {
      void runAnalysis({
        ...base,
        cfg: settings,
        ...overrides,
      });
      return;
    }
    void runAnalysis({
      url: activeUrl,
      tabId: activeTabId,
      cfg: settings,
      existingSession: session,
      supplement: null,
      ...overrides,
    });
  };

  const handleCloneAndAnalyze = async () => {
    if (!settings || !parsedIssue) return;
    const ac = new AbortController();
    setUiError(null);
    setCloning({ line: `正在浅克隆 ${parsedIssue.owner}/${parsedIssue.repo}...`, controller: ac });
    try {
      await cloneRepoStream(
        settings.bridgeUrl,
        settings.token,
        { owner: parsedIssue.owner, repo: parsedIssue.repo },
        (line) => setCloning((prev) => (prev ? { ...prev, line } : prev)),
        ac.signal,
      );
      setCloning(null);
      const updatedRepo = await resolveRepo(settings.bridgeUrl, settings.token, {
        owner: parsedIssue.owner,
        repo: parsedIssue.repo,
      });
      setRepoInfo(updatedRepo);
      handleRetryLast({ repoModePreference: "auto" });
    } catch (err) {
      setCloning(null);
      if (!ac.signal.aborted) {
        setUiError({
          code: "repo_needs_clone",
          message: `克隆失败：${err instanceof Error ? err.message : String(err)}`,
          hint: "可检查 gh/git 权限，或改用「仅 Issue 模式」分析。",
        });
      }
    }
  };

  const handleCancelClone = async () => {
    cloning?.controller.abort();
    setCloning(null);
    if (settings && parsedIssue) {
      await cancelRepoClone(settings.bridgeUrl, settings.token, {
        owner: parsedIssue.owner,
        repo: parsedIssue.repo,
      });
    }
  };

  const handleCancelAnalysis = async () => {
    if (!settings || !progress) return;
    const runIdToCancel = progress.runId ?? undefined;
    // M2: Abort local fetch stream immediately and advance token so stale events are ignored
    activeStreamAbortRef.current?.abort();
    runTokenRef.current++;
    setProgress(null);
    await cancelAnalysis(settings.bridgeUrl, settings.token, {
      runId: runIdToCancel,
      issueKey: parsedIssue?.key,
    });
  };

  const handleSubmitSupplement = () => {
    const trimmed = supplementText.trim();
    if (!trimmed || !settings || !session || progress) return;
    void runAnalysis({
      url: activeUrl,
      tabId: activeTabId,
      cfg: settings,
      existingSession: session,
      supplement: trimmed,
      repoModePreference:
        currentVersion?.repoContext.mode === "issue_only" ? "issue_only" : "auto",
    });
  };

  const handlePrefillQuestion = (questionText: string) => {
    setSupplementText(`关于「${questionText}」：`);
    setComposerFocused(true);
    window.setTimeout(() => {
      const el = composerRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    }, 20);
  };

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyError("");
      return true;
    } catch {
      setCopyError("复制失败，请检查剪贴板权限后重试。");
      return false;
    }
  };

  const handleCopyExport = async (mode: "markdown" | "agent" | "clarify") => {
    if (!session || !currentVersion) return;
    const supplements = session.versions
      .slice(0, effectiveVersionIdx + 1)
      .map((v) => v.supplement)
      .filter((s): s is string => Boolean(s));
    const text =
      mode === "agent"
        ? formatCodingAgentPrompt(
            session.issueSnapshot,
            currentVersion.result,
            currentVersion.repoContext,
            supplements,
          )
        : mode === "clarify"
          ? formatClarificationComment(session.issueSnapshot, currentVersion.result)
          : formatAnalysisAsMarkdown(
              session.issueSnapshot,
              currentVersion.result,
              currentVersion.repoContext,
              currentVersion.version,
              supplements,
            );
    if (!await copyText(text)) return;
    setCopiedMode(mode);
    window.setTimeout(() => setCopiedMode((cur) => (cur === mode ? null : cur)), 1800);
  };

  const handleToggleStepCompleted = async (stepId: string) => {
    if (!session) return;
    const current = new Set(session.completedStepIds ?? []);
    if (current.has(stepId)) {
      current.delete(stepId);
    } else {
      current.add(stepId);
    }
    const nextSession: IssueSession = {
      ...session,
      completedStepIds: Array.from(current),
    };
    setSession(nextSession);
    await saveIssueSession(nextSession);
  };

  const handleOpenHistoryMenu = async () => {
    if (historyMenuOpen) {
      setHistoryMenuOpen(false);
      return;
    }
    const items = await listRecentIssueSessions(12);
    setRecentIssues(items);
    setHistoryMenuOpen(true);
  };

  const handleSelectLocalCandidate = async (localPath: string) => {
    if (!settings || !parsedIssue) return;
    const slug = `${parsedIssue.owner}/${parsedIssue.repo}`.toLowerCase();
    const updated = await saveSettings({
      preferredLocalPaths: { [slug]: localPath },
    });
    setSettings(updated);
    setContextExpanded(false);
    await runAnalysis({
      url: activeUrl,
      tabId: activeTabId,
      cfg: updated,
      existingSession: session,
      supplement: null,
      selectedLocalPath: localPath,
    });
  };

  const statusDotClass =
    connState === "connected" ? "ok" : connState === "checking" ? "warn" : "err";

  const activeIssueTitle =
    session?.issueSnapshot.title ||
    (parsedIssue ? `Issue #${parsedIssue.number}` : "GitHub Issue Advisor");

  const contextSummaryLine = useMemo(() => {
    if (!session || !currentVersion) return null;
    const rc = currentVersion.repoContext;
    const parts: string[] = [];
    if (rc.mode === "issue_only") {
      parts.push("仅 Issue 模式");
    } else {
      parts.push(`${rc.branch ?? "HEAD"}@${rc.commitShort ?? "?"}`);
      parts.push(rc.mode === "local_snapshot" ? "本地快照" : "缓存浅克隆");
    }
    const commentCount = session.issueSnapshot.comments?.length ?? 0;
    parts.push(commentCount > 0 ? `Issue+${commentCount} 评论` : "Issue 正文");
    const refCount = currentVersion.result.referencedFiles.filter((f) => f.verified !== false).length;
    if (refCount > 0) parts.push(`参考 ${refCount} 文件`);
    return parts.join(" · ");
  }, [currentVersion, session]);

  return (
    <div className="app-shell">
      {/* 1. Single sticky 44px top bar */}
      <header className="topbar">
        <span
          className={`status-dot ${statusDotClass}`}
          title={
            connState === "connected"
              ? `Bridge 已连接 · ${health?.selectedAgentId}`
              : connState === "unpaired"
                ? "未配对 Token"
                : "Bridge 未连接"
          }
        />
        <div className="topbar-issue">
          {parsedIssue ? (
            <>
              <span className="topbar-key">{parsedIssue.key}</span>
              <a
                className="topbar-title"
                href={session?.issueSnapshot.url ?? parsedIssue.canonicalUrl}
                target="_blank"
                rel="noreferrer"
                title={activeIssueTitle}
              >
                {activeIssueTitle}
              </a>
            </>
          ) : (
            <span className="topbar-title">GitHub Issue Advisor</span>
          )}
        </div>
        <div className="menu-wrap">
          <button
            className="icon-btn"
            type="button"
            title="最近分析记录"
            disabled={restoringInitialIssue || !settings}
            onClick={() => void handleOpenHistoryMenu()}
          >
            <IconHistory size={15} />
          </button>
          {historyMenuOpen && (
            <div className="menu-popover top-anchor" style={{ minWidth: 240 }}>
              <div
                style={{
                  padding: "4px 8px",
                  fontSize: 11,
                  fontWeight: 600,
                  color: "var(--fg-muted)",
                }}
              >
                最近分析过的 Issue
              </div>
              {recentIssues.length === 0 ? (
                <div style={{ padding: "8px", fontSize: 12, color: "var(--fg-muted)" }}>
                  暂无历史分析记录
                </div>
              ) : (
                recentIssues.map((item) => (
                  <div className="history-row" key={item.key}>
                    <button
                      type="button"
                      className={`menu-item ${item.key === parsedIssue?.key ? "active" : ""}`}
                      onClick={() => {
                        setHistoryMenuOpen(false);
                        setView("main");
                        if (settings) {
                          void loadOrRecoverIssue(item.url, settings, health);
                        }
                      }}
                    >
                      <strong>
                        {item.key} · v{item.versionCount}
                      </strong>
                      <span className="menu-sub">{item.title}</span>
                    </button>
                    <button type="button" className="btn btn-xs" aria-label={`删除 ${item.key} 的历史记录`}
                      onClick={async () => {
                        await clearIssueSession(item.key);
                        if (currentIssueKeyRef.current === item.key) {
                          setSession(null);
                          setViewingVersionIdx(-1);
                        }
                        setRecentIssues(await listRecentIssueSessions());
                      }}>删除</button>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
        <button
          className="icon-btn"
          type="button"
          title="设置"
          onClick={() => setView((v) => (v === "settings" ? "main" : "settings"))}
        >
          <IconGear size={15} />
        </button>
      </header>

      {/* Same-tab navigation prompt */}
      {view === "main" && navSwitchPrompt && (
        <div className="nav-banner">
          <span>
            当前页已切至 <strong>{navSwitchPrompt.issueKey}</strong>
          </span>
          <button
            className="btn btn-xs btn-primary"
            type="button"
            onClick={() => {
              if (!settings) return;
              const target = navSwitchPrompt.url;
              if (navSwitchPrompt.tabId !== undefined) {
                setActiveTabId(navSwitchPrompt.tabId);
              }
              setNavSwitchPrompt(null);
              void loadOrRecoverIssue(target, settings, health);
            }}
          >
            切换
          </button>
        </div>
      )}

      {/* Expandable context summary row (only when an analysis exists) */}
      {view === "main" && session && currentVersion && contextSummaryLine && (
        <div className="context-bar">
          <button
            className="context-summary-btn"
            type="button"
            onClick={() => setContextExpanded((v) => !v)}
          >
            <IconGitBranch size={12} />
            <span className="context-summary-text">{contextSummaryLine}</span>
            {contextExpanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
          </button>

          {contextExpanded && (
            <div className="context-drawer">
              <div className="context-meta-row">
                <span>
                  来源：<strong>{session.issueSnapshot.source}</strong>
                </span>
                <span>·</span>
                <span>
                  正文 {session.issueSnapshot.body.length} 字
                  {session.issueSnapshot.truncated ? "（已截断）" : ""}
                </span>
                {currentVersion.repoContext.fetchedAt && (
                  <>
                    <span>·</span>
                    <span>
                      快照 {new Date(currentVersion.repoContext.fetchedAt).toLocaleTimeString()}
                    </span>
                  </>
                )}
              </div>

              {session.issueSnapshot.labels.length > 0 && (
                <div className="context-meta-row">
                  {session.issueSnapshot.labels.map((l) => (
                    <span key={l} className="badge badge-removed">
                      {l}
                    </span>
                  ))}
                </div>
              )}

              {repoInfo?.status === "local_hit" && repoInfo.candidates.length > 1 && (
                <div className="field">
                  <label>命中多个本地仓库（切换路径）</label>
                  <select
                    value={
                      settings?.preferredLocalPaths[
                        `${session.issueSnapshot.owner}/${session.issueSnapshot.repo}`.toLowerCase()
                      ] ??
                      repoInfo.selectedPath ??
                      ""
                    }
                    onChange={(e) => void handleSelectLocalCandidate(e.target.value)}
                  >
                    {repoInfo.candidates.map((c) => (
                      <option key={c.path} value={c.path}>
                        {c.path} ({c.remoteName})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <div className="section-title" style={{ marginBottom: 4 }}>
                  <IconIssueOpened size={12} /> 已读取的 Issue 标题与正文预览
                </div>
                <div className="context-preview">
                  {session.issueSnapshot.title}
                  {"\n\n"}
                  {session.issueSnapshot.body || "(正文为空)"}
                </div>
              </div>

              {currentVersion.result.referencedFiles.length > 0 && (
                <div>
                  <div className="section-title" style={{ marginBottom: 4 }}>
                    <IconFileCode size={12} /> 参考源码文件（
                    {currentVersion.result.referencedFiles.length}）
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {currentVersion.result.referencedFiles.map((f) => (
                      <div
                        key={f.path}
                        style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5 }}
                      >
                        {f.githubUrl && f.verified !== false ? (
                          <a
                            href={f.githubUrl}
                            target="_blank"
                            rel="noreferrer"
                            style={{ fontFamily: "var(--font-mono)" }}
                          >
                            {f.path}
                          </a>
                        ) : (
                          <span
                            style={{ fontFamily: "var(--font-mono)", color: "var(--fg-subtle)" }}
                          >
                            {f.path} {f.verified === false ? "(未验证)" : ""}
                          </span>
                        )}
                        {f.note && <span style={{ color: "var(--fg-muted)" }}>— {f.note}</span>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Settings View */}
      {view === "settings" && settings ? (
        <SettingsView
          settings={settings}
          health={health}
          onBack={() => setView("main")}
          onHealthRead={setHealth}
          onSaved={async (nextSettings, nextHealth) => {
            await saveSettings(nextSettings);
            setSettings(nextSettings);
            setHealth(nextHealth);
            setUiError(previous => previous && ["agent_auth_required", "agent_model_unavailable",
              "readonly_unverified", "agent_not_found"].includes(previous.code) ? null : previous);
            setConnState(
              nextHealth ? "connected" : nextSettings.token ? "unreachable" : "unpaired",
            );
            if (nextHealth && (!health || !repoInfo) && activeUrl && parseGitHubIssueUrl(activeUrl)) {
              void loadOrRecoverIssue(activeUrl, nextSettings, nextHealth);
            }
          }}
        />
      ) : (
        <>
          {progress && (
            <div className="progress-strip pinned-progress" role="status" aria-live="polite">
              <span className="pulse-dot" />
              <span className="progress-text">
                {progress.stageMessage}
                {progress.filesReadCount > 0 ? ` · ${progress.filesReadCount} 文件` : ""}
                {` · ${elapsedSec}s`}
              </span>
              <button
                className="btn btn-xs btn-danger"
                type="button"
                onClick={() => void handleCancelAnalysis()}
              >
                取消
              </button>
            </div>
          )}
          <main ref={mainScrollRef} className="main-scroll">
            {copyError && <div className="warning-banner" role="status">{copyError}</div>}
            {connState === "unreachable" && (
              <div className="state-card">
                <div className="state-title">
                  <IconAlert size={14} /> 本地 Bridge 未启动
                </div>
                <p className="state-desc">
                  在项目目录运行一次下方命令，再点击「重新连接」。此后扩展会按需启动 Bridge。开发调试时也可手动运行 <code>pnpm dev:bridge</code>。
                </p>
                <div className="code-box">pnpm setup:bridge</div>
                <div className="state-actions">
                  <button
                    className="btn btn-primary"
                    type="button"
                    onClick={async () => {
                      if (!await copyText("pnpm setup:bridge")) return;
                      setCopiedCmdFlag(true);
                      window.setTimeout(() => setCopiedCmdFlag(false), 1500);
                    }}
                  >
                    <IconCopy size={12} /> {copiedCmdFlag ? "已复制命令" : "复制设置命令"}
                  </button>
                  <button
                    className="btn"
                    type="button"
                    onClick={() => void reconnect()}
                  >
                    <IconSync size={12} /> 重新连接
                  </button>
                </div>
              </div>
            )}

            {connState === "health_error" && (
              <div className="state-card">
                <div className="state-title"><IconAlert size={14} /> Bridge 状态检查未完成</div>
                <p className="state-desc">本地服务可访问，请重试连接。</p>
                <button className="btn" type="button" onClick={() => void reconnect()}>
                  <IconSync size={12} /> 重新连接
                </button>
              </div>
            )}
            {connState === "unpaired" && (
              <div className="state-card">
                <div className="state-title">
                  <IconAlert size={14} /> 尚未完成配对
                </div>
                <p className="state-desc">
                  本地 Bridge 已运行。自动连接未完成，可在设置中使用 <code>~/.issue-advisor/token</code> 手动配对。
                </p>
                <div className="state-actions">
                  <button
                    className="btn btn-primary"
                    type="button"
                    onClick={() => setView("settings")}
                  >
                    <IconGear size={12} /> 去填写配对 Token
                  </button>
                </div>
              </div>
            )}

            {connState === "connected" && !parsedIssue && (
              <div className="state-card">
                <div className="state-title">
                  <IconIssueOpened size={14} /> 请打开一个 GitHub Issue 页面
                </div>
                <p className="state-desc">
                  在任意 <code>github.com/owner/repo/issues/123</code> 页面点击「生成处理建议」，即可读取正文并结合代码库生成建议。
                </p>
                <div className="state-actions">
                  <button
                    className="btn"
                    type="button"
                    onClick={async () => {
                      if (!settings) return;
                      const tab = await queryActiveTab();
                      setActiveTabId(tab.tabId);
                      await loadOrRecoverIssue(tab.url, settings, health);
                    }}
                  >
                    <IconSync size={12} /> 检测当前标签页
                  </button>
                </div>
              </div>
            )}

            {cloning && (
              <div className="state-card">
                <div className="state-title">
                  <IconRepo size={14} /> 正在浅克隆仓库到只读缓存...
                </div>
                <div className="code-box">{cloning.line}</div>
                <div className="state-actions">
                  <button
                    className="btn btn-danger"
                    type="button"
                    onClick={() => void handleCancelClone()}
                  >
                    取消克隆
                  </button>
                </div>
              </div>
            )}

            {connState === "connected" && uiError && !cloning && !progress && (
              <div className="state-card">
                <div className="state-title">
                  <IconAlert size={14} />
                  {uiError.code === "repo_needs_clone"
                    ? "本机未找到该仓库"
                    : uiError.code === "agent_model_unavailable" ? "所选模型不可用"
                    : uiError.code === "agent_auth_required"
                      ? "Agent 鉴权或额度受限"
                      : uiError.code === "readonly_unverified"
                        ? "无法核对该 Agent 的只读模式"
                        : uiError.code === "json_repair_failed"
                          ? "模型输出格式校验失败"
                          : "分析失败"}
                </div>
                <p className="state-desc">{uiError.message}</p>
                {uiError.hint && <p className="state-desc">{uiError.hint}</p>}

                {uiError.runId && (
                  <div className="trace-row">
                    <code>Trace ID: {uiError.runId}</code>
                    <button type="button" className="btn btn-xs" aria-label="复制 Trace ID" title="复制 Trace ID"
                      onClick={() => void copyText(uiError.runId!)}>
                      <IconCopy size={12} />
                    </button>
                  </div>
                )}

                {uiError.code === "repo_needs_clone" &&
                  repoInfo?.repoSizeKb &&
                  repoInfo.repoSizeKb > LARGE_REPO_WARNING_KB && (
                    <div className="warning-banner">
                      <IconAlert size={14} />
                      <span>
                        该仓库体积较大（约 {(repoInfo.repoSizeKb / 1024).toFixed(0)} MB），浅克隆可能需要较长时间。
                      </span>
                    </div>
                  )}

                <div className="state-actions">
                  {uiError.code === "repo_needs_clone" ? (
                    <>
                      <button
                        className="btn btn-primary"
                        type="button"
                        onClick={() => void handleCloneAndAnalyze()}
                      >
                        <IconRepo size={12} /> 一键浅克隆并分析
                      </button>
                      <button
                        className="btn"
                        type="button"
                        onClick={() => handleRetryLast({ repoModePreference: "issue_only" })}
                      >
                        仅基于 Issue 分析
                      </button>
                    </>
                  ) : (uiError.code === "readonly_unverified" || uiError.code === "agent_model_unavailable") ? (
                    <>
                      <button
                        className="btn btn-primary"
                        type="button"
                        onClick={() => setView("settings")}
                      >
                        {uiError.code === "agent_model_unavailable" ? "修改分析模型" : "切换已验证 Agent"}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        className="btn btn-primary"
                        type="button"
                        onClick={() => handleRetryLast()}
                      >
                        <IconSync size={12} /> 重试分析
                      </button>
                      {uiError.code === "agent_auth_required" && (
                        <button className="btn" type="button" onClick={() => setView("settings")}>
                          切换其他 Agent
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}

            {connState === "connected" &&
              parsedIssue &&
              !session &&
              !progress &&
              !cloning &&
              !uiError && (
                <div className="state-card">
                  <div className="state-title">
                    <IconIssueOpened size={14} /> 准备分析 {parsedIssue.key}
                  </div>
                  <p className="state-desc">
                    将通过 <strong>{health?.selectedAgentId}</strong> 读取 Issue 正文与近期评论，
                    {repoInfo?.status === "local_hit"
                      ? `并挂载本地仓库只读快照（${repoInfo.selectedPath}）。`
                      : repoInfo?.status === "cached_clone"
                        ? "并挂载已缓存的浅克隆只读快照。"
                        : "并自动定位对应代码仓库。"}
                  </p>
                  <div className="state-actions">
                    <button
                      className="btn btn-primary"
                      type="button"
                      onClick={() =>
                        settings &&
                        void runAnalysis({
                          url: activeUrl,
                          tabId: activeTabId,
                          cfg: settings,
                          existingSession: null,
                          supplement: null,
                        })
                      }
                    >
                      生成处理建议
                    </button>
                    <button
                      className="btn"
                      type="button"
                      onClick={() =>
                        settings &&
                        void runAnalysis({
                          url: activeUrl,
                          tabId: activeTabId,
                          cfg: settings,
                          existingSession: null,
                          supplement: null,
                          repoModePreference: "issue_only",
                        })
                      }
                    >
                      仅 Issue 模式
                    </button>
                  </div>
                </div>
              )}

            {progress &&
              (progress.readFiles.length > 0 || progress.candidates.length > 0 || !currentVersion) && (
              <div className="activity-feed">
                {progress.readFiles.length > 0 && (
                  <div className="card">
                    <div className="section-title" style={{ marginBottom: 6 }}>
                      <IconFileCode size={12} /> Agent 已实时查阅（{progress.readFiles.length}）
                    </div>
                    <div className="activity-file-list">
                      {progress.readFiles.map((filePath) => (
                        <span key={filePath} className="code-chip" title={filePath}>
                          {filePath}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {progress.candidates.length > 0 && (
                  <div className="card">
                    <div className="section-title" style={{ marginBottom: 6 }}>
                      <IconFileCode size={12} /> 预检索候选文件（{progress.candidates.length}）
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                      {progress.candidates.slice(0, 6).map((c) => (
                        <div key={c.path} className="presearch-hit">
                          <span className="presearch-hit-path" title={c.matchedTerms.join(", ")}>
                            {c.path}
                          </span>
                          {c.sampleLines?.[0] && (
                            <span className="presearch-hit-line">
                              L{c.sampleLines[0].line}: {c.sampleLines[0].text}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {!currentVersion && (
                  <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div className="skeleton-block" style={{ width: "35%" }} />
                    <div className="skeleton-block" style={{ width: "95%" }} />
                    <div className="skeleton-block" style={{ width: "80%" }} />
                    <div className="skeleton-block" style={{ width: "45%", marginTop: 8 }} />
                    <div className="skeleton-block" style={{ width: "100%", height: 34 }} />
                    <div className="skeleton-block" style={{ width: "100%", height: 34 }} />
                  </div>
                )}
              </div>
            )}

            {currentVersion && session && (
              <>
                {effectiveVersionIdx < latestVersionIdx && (
                  <div className="change-banner" style={{ alignItems: "center" }}>
                    <span>正在查看历史版本 v{currentVersion.version}</span>
                    <button type="button" className="btn btn-xs" onClick={() => setViewingVersionIdx(latestVersionIdx)}>
                      回到最新 v{session.versions[latestVersionIdx]!.version}
                    </button>
                  </div>
                )}
                {currentVersion.result.untrustedWarning && (
                  <div className="warning-banner">
                    <IconAlert size={14} />
                    <span>{currentVersion.result.untrustedWarning}</span>
                  </div>
                )}

                <div className="section-header" style={{ marginBottom: 0 }}>
                  <a
                    href={session.issueSnapshot.url}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      fontSize: 12,
                      fontWeight: 600,
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    <span>
                      {session.issueSnapshot.title} (#{session.issueSnapshot.number})
                    </span>
                    <IconExternalLink size={11} />
                  </a>

                  <div className="menu-wrap">
                    <button
                      className="btn btn-xs"
                      type="button"
                      onClick={() => setVersionMenuOpen((v) => !v)}
                    >
                      v{currentVersion.version}
                      <IconChevronDown size={11} />
                    </button>
                    {versionMenuOpen && (
                      <div className="menu-popover top-anchor">
                        {session.versions.map((ver, idx) => (
                          <button
                            key={ver.version}
                            type="button"
                            className={`menu-item ${ver.version === currentVersion.version ? "active" : ""}`}
                            onClick={() => {
                              setViewingVersionIdx(idx);
                              setVersionMenuOpen(false);
                            }}
                          >
                            <strong>
                              v{ver.version} {ver.supplement ? "· 补充更新" : "· 初始分析"}
                            </strong>
                            <span className="menu-sub">
                              {ver.supplement ?? new Date(ver.createdAt).toLocaleTimeString()}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {currentVersion.result.changeNote && (
                  <div className="change-banner">
                    <div>
                      <strong>本次调整：</strong>
                      <InlineMarkdown text={currentVersion.result.changeNote} />
                    </div>
                  </div>
                )}

                <section className="card">
                  <div className="section-header">
                    <span className="section-title">问题摘要</span>
                  </div>
                  <p className="summary-text">
                    <InlineMarkdown text={currentVersion.result.summary} />
                  </p>
                </section>

                <section>
                  {(() => {
                    const completedSet = new Set(session.completedStepIds ?? []);
                    const doneCount = currentVersion.result.steps.filter((s) =>
                      completedSet.has(s.id),
                    ).length;
                    return (
                      <div className="section-header">
                        <span className="section-title">
                          建议处理步骤（
                          {doneCount > 0
                            ? `${doneCount}/${currentVersion.result.steps.length}`
                            : currentVersion.result.steps.length}
                          ）
                        </span>
                        <span style={{ fontSize: 11, color: "var(--fg-subtle)" }}>
                          点击序号打卡 · 点击代码行就地预览
                        </span>
                      </div>
                    );
                  })()}
                  <div className="step-list">
                    {currentVersion.result.steps.map((step, idx) => {
                      const cls =
                        step.change === "added"
                          ? "is-added"
                          : step.change === "modified"
                            ? "is-modified"
                            : "";
                      const isDone = (session.completedStepIds ?? []).includes(step.id);
                      const showPrev = Boolean(expandedPrevSteps[step.id]);
                      const snippetKey = JSON.stringify([session.issueSnapshot.key, currentVersion.runId ?? currentVersion.createdAt, step.id]);
                      const selectedRef = openSnippets[snippetKey];
                      const activeSnippetRef = step.codeRefs.find((ref) =>
                        selectedRef && ref.path === selectedRef.path && ref.line === selectedRef.line);
                      return (
                        <div
                          key={step.id}
                          className={`step-card ${cls} ${isDone ? "is-completed" : ""}`}
                        >
                          <div className="step-head">
                            <button
                              type="button"
                              className={`step-num ${isDone ? "checked" : ""}`}
                              title={isDone ? "取消完成标记" : "标记此步骤已完成"}
                              onClick={() => void handleToggleStepCompleted(step.id)}
                            >
                              {isDone ? <IconCheck size={10} /> : idx + 1}
                            </button>
                            <div className="step-body">
                              <InlineMarkdown text={step.text} />
                            </div>
                            {step.change === "added" && (
                              <span className="badge badge-added">新增</span>
                            )}
                            {step.change === "modified" && (
                              <span className="badge badge-modified">已调整</span>
                            )}
                          </div>

                          {step.reason &&
                            (step.change === "added" || step.change === "modified") && (
                              <div className="step-reason">
                                因补充：<InlineMarkdown text={step.reason} />
                              </div>
                            )}

                          {step.change === "modified" && step.previousText && (
                            <>
                              <button
                                type="button"
                                className="diff-prev-toggle"
                                onClick={() =>
                                  setExpandedPrevSteps((prev) => ({
                                    ...prev,
                                    [step.id]: !prev[step.id],
                                  }))
                                }
                              >
                                {showPrev ? "收起调整前原文" : "查看调整前原文"}
                              </button>
                              {showPrev && (
                                <div className="diff-prev-box">
                                  <InlineMarkdown text={step.previousText} />
                                </div>
                              )}
                            </>
                          )}

                          {step.codeRefs.length > 0 && (
                            <div className="code-refs">
                              {step.codeRefs.map((ref, rIdx) => {
                                const label = ref.line ? `${ref.path}:${ref.line}` : ref.path;
                                const isOpen =
                                  activeSnippetRef?.path === ref.path &&
                                  activeSnippetRef?.line === ref.line;

                                if (ref.snippet && ref.verified !== false) {
                                  return (
                                    <span
                                      key={`${ref.path}-${rIdx}`}
                                      className={`code-chip-group ${isOpen ? "is-open" : ""}`}
                                    >
                                      <button
                                        type="button"
                                        className="code-chip-peek"
                                        title={`点击就地预览 ${label} 源码片段`}
                                        onClick={() =>
                                          setOpenSnippets((prev) => ({
                                            ...prev,
                                            [snippetKey]: isOpen ? null : ref,
                                          }))
                                        }
                                      >
                                        <IconFileCode size={11} />
                                        <span>{label}</span>
                                      </button>
                                      {ref.githubUrl && (
                                        <a
                                          className="code-chip-ext"
                                          href={ref.githubUrl}
                                          target="_blank"
                                          rel="noreferrer"
                                          title={`在 GitHub 打开 ${label}`}
                                        >
                                          <IconExternalLink size={10} />
                                        </a>
                                      )}
                                    </span>
                                  );
                                }

                                if (ref.githubUrl && ref.verified !== false) {
                                  return (
                                    <a
                                      key={`${ref.path}-${rIdx}`}
                                      className="code-chip"
                                      href={ref.githubUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                      title={`在 GitHub 打开 ${label}`}
                                    >
                                      <IconFileCode size={11} />
                                      <span>{label}</span>
                                    </a>
                                  );
                                }
                                return (
                                  <span
                                    key={`${ref.path}-${rIdx}`}
                                    className={`code-chip ${ref.verified === false ? "unverified" : ""}`}
                                    title={
                                      ref.verified === false
                                        ? "该路径或行号未在快照中验证通过"
                                        : "已验证存在于本地快照（非远端 commit，无 GitHub 外链）"
                                    }
                                  >
                                    <IconFileCode size={11} />
                                    <span>
                                      {label}
                                      {ref.verified === false ? " (未验证)" : ""}
                                    </span>
                                  </span>
                                );
                              })}
                            </div>
                          )}

                          {activeSnippetRef?.snippet && (
                            <div className="code-snippet-box">
                              <div className="code-snippet-head">
                                <span
                                  className="code-snippet-path"
                                  title={`${activeSnippetRef.path}:${activeSnippetRef.snippet.targetLine}`}
                                >
                                  {activeSnippetRef.path}:{activeSnippetRef.snippet.targetLine}
                                </span>
                                <div className="code-snippet-actions">
                                  {activeSnippetRef.githubUrl && (
                                    <a
                                      href={activeSnippetRef.githubUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                    >
                                      GitHub 查看
                                    </a>
                                  )}
                                  <button
                                    type="button"
                                    style={{
                                      border: "none",
                                      background: "transparent",
                                      color: "var(--fg-muted)",
                                      cursor: "pointer",
                                      fontSize: 10.5,
                                      padding: 0,
                                    }}
                                    onClick={() =>
                                      setOpenSnippets((prev) => ({ ...prev, [snippetKey]: null }))
                                    }
                                  >
                                    收起
                                  </button>
                                </div>
                              </div>
                              <div className="code-snippet-lines">
                                {activeSnippetRef.snippet.lines.map((srcLine, lIdx) => {
                                  const ln = activeSnippetRef.snippet!.startLine + lIdx;
                                  const isTarget = ln === activeSnippetRef.snippet!.targetLine;
                                  return (
                                    <div
                                      key={ln}
                                      className={`code-snippet-line ${isTarget ? "is-target" : ""}`}
                                    >
                                      <span className="code-snippet-ln">{ln}</span>
                                      <span className="code-snippet-src">{srcLine || " "}</span>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}

                    {currentVersion.result.removedSteps.map((rem) => (
                      <div key={rem.id} className="step-card is-removed">
                        <div className="step-head">
                          <span className="step-num">-</span>
                          <div className="step-body step-removed-text">
                            <InlineMarkdown text={rem.text} />
                          </div>
                          <span className="badge badge-removed">已移除</span>
                        </div>
                        {rem.reason && (
                          <div className="step-reason">
                            原因：<InlineMarkdown text={rem.reason} />
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </section>

                <section>
                  {(() => {
                    const openQs = currentVersion.result.openQuestions.filter(
                      (q) => q.status === "open",
                    );
                    const resolvedQs = currentVersion.result.openQuestions.filter(
                      (q) => q.status === "resolved",
                    );
                    return (
                      <>
                        <div className="section-header">
                          <span className="section-title">待澄清信息（{openQs.length}）</span>
                          {openQs.length > 0 && (
                            <button
                              type="button"
                              className="btn btn-xs"
                              title="生成礼貌的 GitHub 澄清回复评论并复制到剪贴板"
                              onClick={() => void handleCopyExport("clarify")}
                            >
                              <IconComment size={11} />{" "}
                              {copiedMode === "clarify" ? "已复制回复" : "复制澄清回复"}
                            </button>
                          )}
                        </div>

                        {openQs.length === 0 ? (
                          <div className="card" style={{ color: "var(--fg-muted)", fontSize: 12 }}>
                            当前没有剩余待澄清信息。
                          </div>
                        ) : (
                          <div className="question-list">
                            {openQs.map((q) => (
                              <div key={q.id} className="question-card">
                                <div className="question-top">
                                  <span className="question-text">
                                    <InlineMarkdown text={q.question} />
                                  </span>
                                  <button
                                    type="button"
                                    className="btn btn-xs"
                                    disabled={Boolean(progress)}
                                    onClick={() => handlePrefillQuestion(q.question)}
                                  >
                                    <IconReply size={11} /> 补充这条
                                  </button>
                                </div>
                                {q.whyItMatters && (
                                  <div className="question-why">
                                    影响：<InlineMarkdown text={q.whyItMatters} />
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}

                        {resolvedQs.length > 0 && (
                          <div style={{ marginTop: 6 }}>
                            <button
                              type="button"
                              className="resolved-toggle"
                              onClick={() => setResolvedExpanded((v) => !v)}
                            >
                              {resolvedExpanded ? (
                                <IconChevronDown size={12} />
                              ) : (
                                <IconChevronRight size={12} />
                              )}
                              <span>已澄清 {resolvedQs.length}</span>
                            </button>
                            {resolvedExpanded && (
                              <div className="question-list" style={{ marginTop: 4 }}>
                                {resolvedQs.map((q) => (
                                  <div key={q.id} className="resolved-card">
                                    <div className="resolved-q">
                                      <InlineMarkdown text={q.question} />
                                    </div>
                                    <div style={{ marginTop: 3, color: "var(--success-fg)" }}>
                                      <IconCheck size={11} />{" "}
                                      <InlineMarkdown
                                        text={q.resolvedBy ?? "已由补充背景澄清"}
                                      />
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </>
                    );
                  })()}
                </section>
              </>
            )}
          </main>

          {connState === "connected" && session && currentVersion && (
            <footer className="composer">
              <div className="composer-row">
                <textarea
                  ref={composerRef}
                  className="composer-input"
                  rows={
                    composerFocused ||
                    supplementText.includes("\n") ||
                    supplementText.length > 42
                      ? 3
                      : 1
                  }
                  placeholder="补充一句会影响方案的背景..."
                  value={supplementText}
                  disabled={Boolean(progress)}
                  onFocus={() => setComposerFocused(true)}
                  onBlur={() => {
                    if (!supplementText.trim()) setComposerFocused(false);
                  }}
                  onChange={(e) => setSupplementText(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      handleSubmitSupplement();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!supplementText.trim() || Boolean(progress)}
                  onClick={handleSubmitSupplement}
                >
                  {progress ? "更新中…" : "更新建议"}
                </button>
              </div>
              <div className="composer-tools">
                <div className="handoff-bar">
                  <button
                    type="button"
                    className="btn btn-xs"
                    title="复制含已验证代码行号与范围边界的修复指令，可直接交给 Claude Code / Codex / Devin / Cursor 执行"
                    onClick={() => void handleCopyExport("agent")}
                  >
                    <IconSparkle size={11} />{" "}
                    {copiedMode === "agent" ? "已复制指令" : "复制给 Agent"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => void handleCopyExport("markdown")}
                  >
                    <IconCopy size={11} />{" "}
                    {copiedMode === "markdown" ? "已复制" : "复制 Markdown"}
                  </button>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <div className="menu-wrap">
                    <button
                      type="button"
                      className="icon-btn"
                      title="更多操作"
                      onClick={() => setMoreMenuOpen((v) => !v)}
                    >
                      <IconKebab size={13} />
                    </button>
                    {moreMenuOpen && (
                      <div className="menu-popover">
                        <button
                          type="button"
                          className="menu-item"
                          disabled={Boolean(progress)}
                          onClick={() => {
                            setMoreMenuOpen(false);
                            if (!settings) return;
                            void runAnalysis({
                              url: activeUrl,
                              tabId: activeTabId,
                              cfg: settings,
                              existingSession: null,
                              supplement: null,
                              forceFreshSnapshot: true,
                            });
                          }}
                        >
                          重新分析（覆盖为新 v1）
                        </button>
                        <button
                          type="button"
                          className="menu-item"
                          disabled={Boolean(progress)}
                          onClick={() => {
                            setMoreMenuOpen(false);
                            if (!settings) return;
                            void runAnalysis({
                              url: activeUrl,
                              tabId: activeTabId,
                              cfg: settings,
                              existingSession: null,
                              supplement: null,
                              repoModePreference: "issue_only",
                              forceFreshSnapshot: true,
                            });
                          }}
                        >
                          以仅 Issue 模式重新分析
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </footer>
          )}
        </>
      )}
    </div>
  );
};
