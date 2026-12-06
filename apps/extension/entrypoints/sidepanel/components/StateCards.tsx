import { useEffect, useRef, useState } from "react";
import { LARGE_REPO_WARNING_KB, type BridgeHealth, type RepoResolveResponse } from "@issue-advisor/shared";
import { getSelectedAgentName, type BridgeConnectionState, type CloneState, type ParsedIssue, type UiErrorState } from "../session-state.js";
import { IconAlert, IconCheck, IconCopy, IconGear, IconIssueOpened, IconRepo, IconSync } from "../icons.js";

interface Props {
  connState: BridgeConnectionState;
  uiError: UiErrorState | null;
  parsedIssue: ParsedIssue | null;
  cloning: CloneState | null;
  hasSession: boolean;
  progress: boolean;
  health: BridgeHealth | null;
  repoInfo: RepoResolveResponse | null;
  copiedCmdFlag: boolean;
  copyText: (text: string) => Promise<boolean>;
  onCopyCommand: () => void;
  reconnect: () => void;
  onDetectTab: () => void;
  onSettings: () => void;
  handleCancelClone: () => void;
  handleCloneAndAnalyze: () => void;
  onRetry: (mode?: "issue_only") => void;
  onAnalyze: (mode: "auto" | "issue_only") => void;
}

export function StateCards({
  connState, uiError, parsedIssue, cloning, hasSession, progress, health, repoInfo,
  copiedCmdFlag, copyText, onCopyCommand, reconnect, onDetectTab, onSettings,
  handleCancelClone, handleCloneAndAnalyze, onRetry, onAnalyze,
}: Props) {
  const [copiedTrace, setCopiedTrace] = useState(false);
  const copiedTraceTimer = useRef<number | undefined>(undefined);
  const traceRunId = uiError?.runId;
  useEffect(() => {
    setCopiedTrace(false);
    window.clearTimeout(copiedTraceTimer.current);
  }, [traceRunId]);
  useEffect(() => () => window.clearTimeout(copiedTraceTimer.current), []);

  const handleCopyTrace = async (runId: string) => {
    if (!await copyText(runId)) return;
    setCopiedTrace(true);
    window.clearTimeout(copiedTraceTimer.current);
    copiedTraceTimer.current = window.setTimeout(() => setCopiedTrace(false), 1500);
  };

  return (
    <>
      {connState === "checking" && !hasSession && !progress && !cloning && (
        <div className="state-card" role="status" aria-live="polite">
          <div className="state-title">
            <span className="pulse-dot" /> 正在连接本地 Bridge…
          </div>
          <p className="state-desc">正在检查本地服务状态与可用 Agent，请稍候。</p>
        </div>
      )}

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
              onClick={onCopyCommand}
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
          <div className="state-actions">
            <button className="btn" type="button" onClick={() => void reconnect()}>
              <IconSync size={12} /> 重新连接
            </button>
          </div>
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
              onClick={onSettings}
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
              onClick={onDetectTab}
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
          {cloning.issueKey !== parsedIssue?.key && <p className="state-desc">{cloning.owner}/{cloning.repo}</p>}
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
              : uiError.code === "agent_not_found"
                ? "未找到所选 Agent"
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
              <button type="button" className="btn btn-xs" aria-label="复制 Trace ID" title={copiedTrace ? "已复制 Trace ID" : "复制 Trace ID"}
                onClick={() => void handleCopyTrace(uiError.runId!)}>
                {copiedTrace ? <><IconCheck size={11} /> 已复制</> : <IconCopy size={12} />}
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
                  onClick={() => onRetry("issue_only")}
                >
                  仅基于 Issue 分析
                </button>
              </>
            ) : uiError.code === "agent_not_found" ? (
              <>
                <button
                  className="btn btn-primary"
                  type="button"
                  onClick={onSettings}
                >
                  <IconGear size={12} /> 前往设置
                </button>
                <button
                  className="btn"
                  type="button"
                  onClick={() => onRetry()}
                >
                  <IconSync size={12} /> 重试分析
                </button>
              </>
            ) : (uiError.code === "readonly_unverified" || uiError.code === "agent_model_unavailable") ? (
              <>
                <button
                  className="btn btn-primary"
                  type="button"
                  onClick={onSettings}
                >
                  {uiError.code === "agent_model_unavailable" ? "修改分析模型" : "切换已验证 Agent"}
                </button>
              </>
            ) : (
              <>
                <button
                  className="btn btn-primary"
                  type="button"
                  onClick={() => onRetry()}
                >
                  <IconSync size={12} /> 重试分析
                </button>
                {uiError.code === "agent_auth_required" && (
                  <button className="btn" type="button" onClick={onSettings}>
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
        !hasSession &&
        !progress &&
        !cloning &&
        !uiError && (
          <div className="state-card">
            <div className="state-title">
              <IconIssueOpened size={14} /> 准备分析 {parsedIssue.key}
            </div>
            <p className="state-desc">
              将通过 <strong>{getSelectedAgentName(health)}</strong> 读取 Issue 正文与近期评论，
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
                onClick={() => onAnalyze("auto")}
              >
                生成处理建议
              </button>
              <button
                className="btn"
                type="button"
                onClick={() => onAnalyze("issue_only")}
              >
                仅 Issue 模式
              </button>
            </div>
          </div>
        )}
    </>
  );
}
