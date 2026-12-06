import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  parseGitHubIssueUrl, type AnalysisResult, type AnalyzeSseEvent, type BridgeHealth,
  type IssueSession, type IssueSnapshot, type RepoResolveResponse,
} from "@issue-advisor/shared";
import {
  BridgeHttpError, analyzeIssueStream, cancelAnalysis, fetchIssueFromBridge, fetchLatestRun, resolveRepo,
} from "../../utils/bridge-api.js";
import type { connectBridge } from "../../utils/auto-connect.js";
import { extractIssueFromTabDom } from "../../utils/dom-extractor.js";
import { BridgeStreamError, watchRunStream } from "../../utils/run-stream.js";
import { loadIssueSession, saveIssueSession, type ExtensionSettings } from "../../utils/storage.js";
import {
  mergeRunResultIntoSession, type ActiveProgressState, type RunAnalysisOptions, type UiErrorState,
} from "./session-state.js";

async function fetchIssueSnapshot(
  url: string,
  tabId: number | null,
  cfg: ExtensionSettings,
): Promise<IssueSnapshot> {
  const parsed = parseGitHubIssueUrl(url);
  if (!parsed) throw new Error("当前页面不是 GitHub Issue");

  try {
    return await fetchIssueFromBridge(cfg.bridgeUrl, cfg.token, {
      owner: parsed.owner,
      repo: parsed.repo,
      number: parsed.number,
    });
  } catch (error) {
    if (error instanceof BridgeHttpError && [401, 403].includes(error.status)) throw error;
    if (tabId !== null) {
      const domSnap = await extractIssueFromTabDom(tabId, url).catch(() => null);
      if (domSnap) return domSnap;
    }
    if (error instanceof TypeError) {
      throw new BridgeStreamError("bridge_unreachable", "无法连接到本地 Bridge。");
    }
    throw new Error("无法通过 gh CLI、GitHub API 或页面 DOM 读取该 Issue 内容");
  }
}

interface RunCallbacks {
  currentIssueKeyRef: RefObject<string | null>;
  healthRef: RefObject<BridgeHealth | null>;
  checkBridge: typeof connectBridge;
  onResult: (session: IssueSession) => void;
  onSupplementSaved: (key: string, submitted: string) => void;
  onScrollToTop: () => void;
  onConnectionLost: (state: "unreachable" | "unpaired") => void;
  setRepoInfo: (info: RepoResolveResponse) => void;
  setUiError: (error: UiErrorState | null) => void;
}

export function useIssueRuns({
  currentIssueKeyRef, healthRef, checkBridge, onResult, onSupplementSaved, onScrollToTop,
  onConnectionLost, setRepoInfo, setUiError,
}: RunCallbacks) {
  const [progress, setProgress] = useState<ActiveProgressState | null>(null);
  const progressRef = useRef(progress);
  progressRef.current = progress;
  const runTokenRef = useRef(0);
  const activeStreamAbortRef = useRef<AbortController | null>(null);
  const lastRequestRef = useRef<RunAnalysisOptions | null>(null);

  const detach = useCallback(() => {
    activeStreamAbortRef.current?.abort();
    runTokenRef.current++;
    setProgress(null);
  }, []);
  useEffect(() => () => {
    activeStreamAbortRef.current?.abort();
    runTokenRef.current++;
  }, []);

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
        const isStillCurrent = () =>
          runTokenRef.current === params.token && currentIssueKeyRef.current === params.issueKey;

        if (event.type === "run_started") {
          if (!isStillCurrent()) return;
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
          if (!isStillCurrent()) return;
          setProgress((prev) => (prev ? { ...prev, stageMessage: event.message } : prev));
        } else if (event.type === "presearch") {
          if (!isStillCurrent()) return;
          setProgress((prev) => (prev ? { ...prev, candidates: event.candidates } : prev));
        } else if (event.type === "tool_activity") {
          if (!isStillCurrent()) return;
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

            if (resolvedSupplement) onSupplementSaved(params.issueKey, resolvedSupplement);
            if (isStillCurrent()) {
              onResult(merged.session);
              setProgress(null);
              if (resolvedSupplement) {
                onScrollToTop();
              }
            }
          })().catch(error => {
            if (!isStillCurrent()) return;
            setProgress(null);
            setUiError({ code: "internal_error", message: String(error), runId: event.runId });
          });
        } else if (event.type === "error") {
          if (!isStillCurrent()) return;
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
                if (isStillCurrent()) setRepoInfo(res);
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
    [currentIssueKeyRef, onResult, onSupplementSaved, onScrollToTop, setRepoInfo, setUiError],
  );

  const handleStreamFailure = useCallback((error: unknown) => {
    setProgress(null);
    if (error instanceof BridgeStreamError && error.code === "bridge_unreachable") {
      onConnectionLost("unreachable");
      setUiError(null);
    } else if (error instanceof BridgeHttpError && error.status === 401) {
      onConnectionLost("unpaired");
      setUiError({ code: "unauthorized", message: "Bridge 配对 Token 失效，请重新配置。" });
    } else {
      setUiError({
        code: error instanceof BridgeStreamError ? error.code : "internal_error",
        message: error instanceof Error ? error.message : String(error),
        runId: error instanceof BridgeStreamError ? error.runId : progressRef.current?.runId ?? undefined,
      });
    }
  }, [onConnectionLost, setUiError]);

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
    [createStreamEventHandler, handleStreamFailure, setUiError],
  );

  const runAnalysis = useCallback(
    async (opts: RunAnalysisOptions) => {
      const parsed = parseGitHubIssueUrl(opts.url);
      if (!parsed || parsed.key !== currentIssueKeyRef.current) return;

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

      let acceptedRunId: string | undefined;
      let snapshot = opts.supplement && !opts.forceFreshSnapshot ? opts.existingSession?.issueSnapshot : undefined;
      const attempt = async (cfg: ExtensionSettings) => {
        const issueSnapshot = snapshot ?? await fetchIssueSnapshot(opts.url, opts.tabId, cfg);
        snapshot = issueSnapshot;

        if (streamAbort.signal.aborted || runTokenRef.current !== myToken) return;

        const repoSlug = `${parsed.owner}/${parsed.repo}`.toLowerCase();
        const chosenLocalPath =
          opts.selectedLocalPath ?? cfg.preferredLocalPaths[repoSlug];

        const previousVersions =
          opts.supplement && opts.existingSession ? opts.existingSession.versions : [];
        const previousResult: AnalysisResult | null =
          previousVersions.length > 0
            ? previousVersions[previousVersions.length - 1]!.result
            : null;
        const previousSupplements = previousVersions
          .map((v) => v.supplement)
          .filter((s): s is string => Boolean(s));

        const applyEvent = createStreamEventHandler({
          token: myToken,
          issueKey: parsed.key,
          owner: parsed.owner,
          repo: parsed.repo,
          cfg,
          fallbackIssueSnapshot: issueSnapshot,
          existingSession: opts.existingSession,
          supplement: opts.supplement,
        });

        const onEvent = (event: AnalyzeSseEvent, snapshot?: IssueSnapshot) => {
          if (event.type === "run_started") acceptedRunId = event.runId;
          applyEvent(event, snapshot);
        };
        if (acceptedRunId) {
          const latest = await fetchLatestRun(cfg.bridgeUrl, cfg.token, parsed.key);
          if (streamAbort.signal.aborted) return;
          if (latest.found && latest.runId === acceptedRunId) {
            if (latest.status === "completed" && latest.result) {
              onEvent({ type: "result", ...latest.result }, latest.result.issueSnapshot);
              return;
            }
            if (latest.status === "error" && latest.error) {
              onEvent({ type: "error", ...latest.error, runId: acceptedRunId });
              return;
            }
            if (latest.status === "running") {
              await watchRunStream({
                bridgeUrl: cfg.bridgeUrl, token: cfg.token, issueKey: parsed.key,
                signal: streamAbort.signal, runId: acceptedRunId, onEvent,
              });
              return;
            }
          }
        }
        await watchRunStream({
          bridgeUrl: cfg.bridgeUrl, token: cfg.token, issueKey: parsed.key,
          signal: streamAbort.signal, onEvent,
          start: handle => analyzeIssueStream(cfg.bridgeUrl, cfg.token, {
            issueSnapshot, supplement: opts.supplement, previousSupplements, previousResult,
            selectedLocalPath: chosenLocalPath,
            repoModePreference: opts.repoModePreference ?? "auto",
          }, handle, streamAbort.signal),
        });
      };

      let cfg = opts.cfg;
      const reconnectForRun = async () => {
        const connection = await checkBridge(cfg);
        if (streamAbort.signal.aborted) return false;
        if (connection.state !== "connected") {
          setProgress(null);
          return false;
        }
        cfg = connection.settings;
        return true;
      };
      try {
        if (!healthRef.current && !await reconnectForRun()) return;
        try {
          await attempt(cfg);
        } catch (error) {
          const retryable = (error instanceof BridgeHttpError && error.status === 401) ||
            (error instanceof BridgeStreamError && error.code === "bridge_unreachable");
          if (streamAbort.signal.aborted || !retryable) throw error;
          if (await reconnectForRun()) await attempt(cfg);
        }
      } catch (err) {
        if (streamAbort.signal.aborted || runTokenRef.current !== myToken) return;
        handleStreamFailure(err);
      }
    },
    [checkBridge, createStreamEventHandler, currentIssueKeyRef, handleStreamFailure, healthRef, setUiError],
  );

  const cancelRun = async (settings: ExtensionSettings) => {
    if (!progress) return;
    const runIdToCancel = progress.runId ?? undefined;
    // M2: Abort local fetch stream immediately and advance token so stale events are ignored
    detach();
    await cancelAnalysis(settings.bridgeUrl, settings.token, {
      runId: runIdToCancel,
      issueKey: currentIssueKeyRef.current ?? undefined,
    });
  };

  return { progress, progressRef, detach, runAnalysis, attachToRunningStream, lastRequestRef, cancelRun };
}
