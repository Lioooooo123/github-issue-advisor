import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatAnalysisAsMarkdown,
  formatClarificationComment,
  formatCodingAgentPrompt,
  parseGitHubIssueUrl,
  type BridgeHealth,
  type IssueSession,
  type RepoResolveResponse,
} from "@issue-advisor/shared";
import {
  cancelRepoClone,
  cloneRepoStream,
  fetchLatestRun,
  resolveRepo,
} from "../../utils/bridge-api.js";
import { connectBridge } from "../../utils/auto-connect.js";
import {
  clearIssueSession,
  listRecentIssueSessions,
  loadIssueSession,
  saveIssueSession,
  saveSettings,
  type ExtensionSettings,
  type RecentIssueSummary,
} from "../../utils/storage.js";
import { usePanelTabs, type TabNavigation } from "./use-panel-tabs.js";
import { useIssueRuns } from "./use-issue-runs.js";
import { SettingsView } from "./SettingsView.js";
import { TopBar } from "./components/TopBar.js";
import { ContextBar } from "./components/ContextBar.js";
import { PinnedProgressBar } from "./components/PinnedProgressBar.js";
import { ActivityFeed } from "./components/ActivityFeed.js";
import { AnalysisView, collapsedAnalysisDetails } from "./components/AnalysisView.js";
import { StateCards } from "./components/StateCards.js";
import { ComposerFooter } from "./components/ComposerFooter.js";
import {
  mergeRunResultIntoSession, type CopyMode, type CloneState, type BridgeConnectionState,
  type UiErrorState, type RunAnalysisOptions,
} from "./session-state.js";

export const App: React.FC = () => {
  const [settings, setSettings] = useState<ExtensionSettings | null>(null);
  const [connState, setConnState] = useState<BridgeConnectionState>("checking");
  const [health, setHealth] = useState<BridgeHealth | null>(null);
  const [view, setView] = useState<"main" | "settings">("main");

  const [activeUrl, setActiveUrl] = useState<string>("");
  const [navSwitchPrompt, setNavSwitchPrompt] = useState<TabNavigation | null>(null);

  const [session, setSession] = useState<IssueSession | null>(null);
  const [viewingVersionIdx, setViewingVersionIdx] = useState<number>(-1);
  const [repoInfo, setRepoInfo] = useState<RepoResolveResponse | null>(null);

  const [analysisDetails, setAnalysisDetails] = useState(collapsedAnalysisDetails);
  const [contextExpanded, setContextExpanded] = useState(false);

  const [versionMenuOpen, setVersionMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const [recentIssues, setRecentIssues] = useState<RecentIssueSummary[]>([]);

  const [cloning, setCloning] = useState<CloneState | null>(null);
  useEffect(() => {
    const controller = cloning?.controller;
    return () => controller?.abort();
  }, [cloning?.controller]);
  const [uiError, setUiError] = useState<UiErrorState | null>(null);

  const [supplementText, setSupplementText] = useState("");
  const [composerFocused, setComposerFocused] = useState(false);
  const [copiedMode, setCopiedMode] = useState<CopyMode | null>(null);
  const [copiedCmdFlag, setCopiedCmdFlag] = useState(false);

  const [actionError, setActionError] = useState("");
  const [settingsBusy, setSettingsBusy] = useState(false);
  const mainScrollRef = useRef<HTMLElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const currentIssueKeyRef = useRef<string | null>(null);

  const drafts = useRef(new Map<string, string>());
  const copiedModeTimer = useRef<number | undefined>(undefined);
  const copiedCmdTimer = useRef<number | undefined>(undefined);
  const prefillTimer = useRef<number | undefined>(undefined);
  const sessionRef = useRef(session);
  const stepWrites = useRef(Promise.resolve());
  const healthRef = useRef(health);
  const navigation = useRef(0);
  const mounted = useRef(false);

  sessionRef.current = session;
  healthRef.current = health;

  const updateDraft = (text: string) => {
    const key = currentIssueKeyRef.current;
    if (key) {
      if (text) drafts.current.set(key, text);
      else drafts.current.delete(key);
    }
    setSupplementText(text);
  };

  const parsedIssue = useMemo(() => parseGitHubIssueUrl(activeUrl), [activeUrl]);
  const latestVersionIdx = (session?.versions.length ?? 0) - 1;
  const effectiveVersionIdx = viewingVersionIdx >= 0 && viewingVersionIdx <= latestVersionIdx
    ? viewingVersionIdx : latestVersionIdx;
  const version = session?.versions[effectiveVersionIdx];
  const currentVersion = version?.result && version.repoContext ? version : null;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      navigation.current++;
      window.clearTimeout(copiedModeTimer.current);
      window.clearTimeout(copiedCmdTimer.current);
      window.clearTimeout(prefillTimer.current);
    };
  }, []);

  const closeMenus = useCallback(() => {
    setVersionMenuOpen(false);
    setMoreMenuOpen(false);
    setHistoryMenuOpen(false);
  }, []);

  useEffect(() => {
    if (view === "settings") closeMenus();
  }, [view, closeMenus]);

  // Close open popovers on outside click or Escape
  useEffect(() => {
    if (!versionMenuOpen && !moreMenuOpen && !historyMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest(".menu-wrap")) {
        closeMenus();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeMenus();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [historyMenuOpen, moreMenuOpen, versionMenuOpen, closeMenus]);

  const checkBridge = useCallback(async (cfg: ExtensionSettings) => {
    setConnState(previous => previous === "connected" ? previous : "checking");
    const connection = await connectBridge(cfg);
    if (!mounted.current) return connection;
    healthRef.current = connection.health;
    setConnState(connection.state);
    setSettings(connection.settings);
    setHealth(connection.health);
    return connection;
  }, []);

  const onResult = useCallback((next: IssueSession) => {
    setSession(next);
    setViewingVersionIdx(next.versions.length - 1);
  }, []);
  const onSupplementSaved = useCallback((key: string, submitted: string) => {
    if (drafts.current.get(key)?.trim() !== submitted) return;
    drafts.current.delete(key);
    if (mounted.current && currentIssueKeyRef.current === key) setSupplementText("");
  }, []);
  const onScrollToTop = useCallback(() => {
    mainScrollRef.current?.scrollTo?.({ top: 0, behavior: "smooth" });
  }, []);
  const onConnectionLost = useCallback((state: "unreachable" | "unpaired") => {
    setHealth(null);
    setConnState(state);
  }, []);
  const { progress, progressRef, detach, runAnalysis, attachToRunningStream, lastRequestRef, cancelRun } =
    useIssueRuns({ currentIssueKeyRef, healthRef, checkBridge, onResult, onSupplementSaved,
      onScrollToTop, onConnectionLost, setRepoInfo, setUiError });

  const loadOrRecoverIssue = useCallback(
    async (
      url: string,
      cfg: ExtensionSettings,
      currentHealth: BridgeHealth | null,
      autoAnalyzeTab?: number | null,
    ) => {
      detach();

      const request = ++navigation.current;
      const parsed = parseGitHubIssueUrl(url);
      const nextKey = parsed?.key ?? null;
      if (currentIssueKeyRef.current !== nextKey) {
        currentIssueKeyRef.current = nextKey;
        sessionRef.current = null;
        setSession(null);
        setViewingVersionIdx(-1);
        setSupplementText(nextKey ? drafts.current.get(nextKey) ?? "" : "");
        setActionError("");
        setCopiedMode(null);
        setCopiedCmdFlag(false);
        setComposerFocused(false);
        setAnalysisDetails(collapsedAnalysisDetails);
        window.clearTimeout(copiedModeTimer.current);
        window.clearTimeout(copiedCmdTimer.current);
        window.clearTimeout(prefillTimer.current);
      }
      setActiveUrl(url);
      setNavSwitchPrompt(null);
      setUiError(null);
      setRepoInfo(null);
      setContextExpanded(false);
      closeMenus();

      if (!parsed) {
        setSession(null);
        setViewingVersionIdx(-1);
        return;
      }

      await stepWrites.current;
      let loaded = await loadIssueSession(parsed.key);
      if (request !== navigation.current) return;
      setSession(loaded);
      setViewingVersionIdx(loaded ? loaded.versions.length - 1 : -1);

      if (currentHealth) {
        resolveRepo(cfg.bridgeUrl, cfg.token, { owner: parsed.owner, repo: parsed.repo })
          .then((res) => {
            if (request === navigation.current) setRepoInfo(res);
          })
          .catch(() => {});

        // B1: Recover completed or still-running runs even when `loaded` is null!
        try {
          const latest = await fetchLatestRun(cfg.bridgeUrl, cfg.token, parsed.key);
          if (request !== navigation.current) {
            return;
          }
          if (latest.found && latest.status === "completed" && latest.result) {
            const merged = mergeRunResultIntoSession(loaded, latest.result);
            if (merged.changed) {
              await saveIssueSession(merged.session);
            }
            if (request !== navigation.current) return;
            if (latest.result.supplement && merged.changed) {
              onSupplementSaved(parsed.key, latest.result.supplement);
            }
            loaded = merged.session;
            setSession(loaded);
            setViewingVersionIdx(loaded.versions.length - 1);
          } else if (latest.found && latest.status === "running") {
            void attachToRunningStream({
              issueKey: parsed.key,
              owner: parsed.owner,
              repo: parsed.repo,
              cfg,
              existingSession: loaded,
              runId: latest.runId,
            });
            return;
          }
        } catch {
          // ignore recovery failures
        }
      }

      if (request === navigation.current && currentHealth && autoAnalyzeTab !== undefined && !loaded?.versions.length) {
        void runAnalysis({ url, tabId: autoAnalyzeTab, cfg, existingSession: loaded, supplement: null });
      }
    },
    [attachToRunningStream, closeMenus, detach, runAnalysis, onSupplementSaved],
  );

  const onAnalyzeTrigger = useCallback(() => setView("main"), []);
  const { activeTabId, setActiveTabId, restoringInitialIssue, reconnect, detectActiveTab } = usePanelTabs({
    settings, health, activeUrl, navigation, currentIssueKeyRef, progressRef, checkBridge,
    loadOrRecoverIssue, onAnalyzeTrigger, setNavSwitchPrompt,
  });

  const startFreshAnalysis = (repoModePreference: "auto" | "issue_only", forceFreshSnapshot = false) => {
    if (settings) void runAnalysis({
      url: activeUrl, tabId: activeTabId, cfg: settings, existingSession: null,
      supplement: null, repoModePreference, forceFreshSnapshot,
    });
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
    if (!settings || !parsedIssue || cloning) return;
    const ac = new AbortController();
    setUiError(null);
    const { owner, repo, key: issueKey } = parsedIssue;
    setCloning({ owner, repo, issueKey, line: `正在浅克隆 ${owner}/${repo}...`, controller: ac });
    try {
      await cloneRepoStream(
        settings.bridgeUrl,
        settings.token,
        { owner: parsedIssue.owner, repo: parsedIssue.repo },
        (line) => setCloning((prev) => (prev?.controller === ac ? { ...prev, line } : prev)),
        ac.signal,
      );
      if (ac.signal.aborted || currentIssueKeyRef.current !== issueKey) return;
      const updatedRepo = await resolveRepo(settings.bridgeUrl, settings.token, {
        owner: parsedIssue.owner,
        repo: parsedIssue.repo,
      });
      if (ac.signal.aborted || currentIssueKeyRef.current !== issueKey) return;
      setRepoInfo(updatedRepo);
      handleRetryLast({ repoModePreference: "auto" });
    } catch (err) {
      if (!ac.signal.aborted && currentIssueKeyRef.current === parsedIssue.key) {
        setUiError({
          code: "repo_needs_clone",
          message: `克隆失败：${err instanceof Error ? err.message : String(err)}`,
          hint: "可检查 gh/git 权限，或改用「仅 Issue 模式」分析。",
        });
      }
    } finally {
      if (mounted.current) setCloning(prev => prev?.controller === ac ? null : prev);
    }
  };

  const handleCancelClone = async () => {
    cloning?.controller.abort();
    setCloning(null);
    if (settings && cloning) {
      await cancelRepoClone(settings.bridgeUrl, settings.token, {
        owner: cloning.owner,
        repo: cloning.repo,
      });
    }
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
    updateDraft(`关于「${questionText}」：`);
    setComposerFocused(true);
    window.clearTimeout(prefillTimer.current);
    prefillTimer.current = window.setTimeout(() => {
      const el = composerRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    }, 20);
  };

  const copyText = async (text: string) => {
    const request = navigation.current;
    try {
      await navigator.clipboard.writeText(text);
      if (!mounted.current || request !== navigation.current) return false;
      setActionError("");
      return true;
    } catch {
      if (!mounted.current || request !== navigation.current) return false;
      setActionError("复制失败，请检查剪贴板权限后重试。");
      return false;
    }
  };

  const handleCopyCommand = async () => {
    if (!await copyText("pnpm setup:bridge")) return;
    setCopiedCmdFlag(true);
    window.clearTimeout(copiedCmdTimer.current);
    copiedCmdTimer.current = window.setTimeout(() => setCopiedCmdFlag(false), 1500);
  };

  const handleCopyExport = async (mode: CopyMode) => {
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
    window.clearTimeout(copiedModeTimer.current);
    copiedModeTimer.current = window.setTimeout(() => setCopiedMode((cur) => (cur === mode ? null : cur)), 1800);
  };

  const handleToggleStepCompleted = (stepId: string) => {
    const session = sessionRef.current;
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
    sessionRef.current = nextSession;
    setSession(nextSession);
    const errorMessage = "无法保存步骤完成状态，请重试。";
    stepWrites.current = stepWrites.current.then(async () => {
      try {
        await saveIssueSession(nextSession);
        if (mounted.current && sessionRef.current === nextSession) {
          setActionError(previous => previous === errorMessage ? "" : previous);
        }
      } catch {
        const saved = await loadIssueSession(session.issueSnapshot.key).catch(() => session);
        if (mounted.current && sessionRef.current === nextSession) {
          sessionRef.current = saved;
          setSession(saved);
          setActionError(errorMessage);
        }
      }
    });
  };

  const handleOpenHistoryMenu = async () => {
    if (historyMenuOpen) {
      setHistoryMenuOpen(false);
      return;
    }
    setHistoryMenuOpen(true);
    setRecentIssues(await listRecentIssueSessions(12));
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

  return (
    <div className="app-shell">
      {/* 1. Single sticky 44px top bar */}
      <TopBar connState={connState} health={health} parsedIssue={parsedIssue} session={session}
        historyDisabled={restoringInitialIssue || !settings || settingsBusy} historyMenuOpen={historyMenuOpen}
        settingsOpen={view === "settings"} settingsDisabled={!settings || settingsBusy}
        recentIssues={recentIssues} onToggleHistory={handleOpenHistoryMenu}
        onSelectIssue={url => {
          setHistoryMenuOpen(false);
          setView("main");
          if (settings) void loadOrRecoverIssue(url, settings, health);
        }}
        onDeleteIssue={async key => {
          await stepWrites.current;
          await clearIssueSession(key);
          if (currentIssueKeyRef.current === key) {
            setSession(null);
            setViewingVersionIdx(-1);
          }
          setRecentIssues(await listRecentIssueSessions());
        }}
        onToggleSettings={() => setView(v => v === "settings" ? "main" : "settings")}
      />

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
      {view === "main" && session && currentVersion && (
        <ContextBar session={session} currentVersion={currentVersion} repoInfo={repoInfo} settings={settings}
          contextExpanded={contextExpanded} setContextExpanded={setContextExpanded}
          handleSelectLocalCandidate={handleSelectLocalCandidate} />
      )}

      {/* Settings View */}
      {view === "settings" && settings ? (
        <SettingsView
          settings={settings}
          health={health}
          onBack={() => setView("main")}
          onBusyChange={setSettingsBusy}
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
          {progress && <PinnedProgressBar progress={progress} onCancel={() => settings && void cancelRun(settings)} />}
          <main ref={mainScrollRef} className="main-scroll">
            {actionError && (
              <div className="warning-banner" role="alert">
                <span className="warning-banner-body">{actionError}</span>
                <button
                  type="button"
                  className="banner-dismiss"
                  aria-label="关闭提示"
                  onClick={() => setActionError("")}
                >
                  关闭
                </button>
              </div>
            )}
            <StateCards connState={connState} parsedIssue={parsedIssue} uiError={uiError}
              cloning={cloning} hasSession={!!session} progress={!!progress} health={health}
              repoInfo={repoInfo} copiedCmdFlag={copiedCmdFlag} copyText={copyText}
              onCopyCommand={handleCopyCommand} reconnect={reconnect} onDetectTab={detectActiveTab}
              onSettings={() => setView("settings")} handleCancelClone={handleCancelClone}
              handleCloneAndAnalyze={handleCloneAndAnalyze}
              onRetry={mode => handleRetryLast(mode ? { repoModePreference: mode } : undefined)}
              onAnalyze={mode => startFreshAnalysis(mode)} />

            {progress &&
              (progress.readFiles.length > 0 || progress.candidates.length > 0 || !currentVersion) && (
                <ActivityFeed progress={progress} hasVersion={!!currentVersion} />
            )}

            {currentVersion && session && (
              <AnalysisView details={analysisDetails} setDetails={setAnalysisDetails} session={session} currentVersion={currentVersion}
                effectiveVersionIdx={effectiveVersionIdx} setViewingVersionIdx={setViewingVersionIdx}
                versionMenuOpen={versionMenuOpen} setVersionMenuOpen={setVersionMenuOpen} progress={!!progress}
                canFollowUp={connState === "connected"}
                copiedMode={copiedMode} handleCopyExport={handleCopyExport}
                handleToggleStepCompleted={handleToggleStepCompleted} handlePrefillQuestion={handlePrefillQuestion} />
            )}
          </main>

          {connState === "connected" && session && currentVersion && (
            <ComposerFooter composerRef={composerRef} composerFocused={composerFocused}
              setComposerFocused={setComposerFocused} supplementText={supplementText}
              setSupplementText={updateDraft} progress={!!progress} copiedMode={copiedMode}
              moreMenuOpen={moreMenuOpen} setMoreMenuOpen={setMoreMenuOpen}
              handleSubmitSupplement={handleSubmitSupplement} handleCopyExport={handleCopyExport}
              onReanalyze={mode => startFreshAnalysis(mode, true)} />
          )}
        </>
      )}
    </div>
  );
};
