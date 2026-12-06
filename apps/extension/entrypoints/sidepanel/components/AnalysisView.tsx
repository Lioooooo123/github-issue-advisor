import type { IssueSession, IssueVersion, CodeRef } from "@issue-advisor/shared";
import { InlineMarkdown } from "../../../utils/inline-markdown.js";
import type { CopyMode } from "../session-state.js";
import { IconAlert, IconCheck, IconChevronDown, IconChevronRight, IconComment, IconExternalLink, IconFileCode, IconReply } from "../icons.js";

export interface AnalysisDetails {
  resolvedExpanded: boolean;
  expandedPrevSteps: Record<string, boolean>;
  openSnippets: Record<string, CodeRef | null>;
}
export const collapsedAnalysisDetails: AnalysisDetails = {
  resolvedExpanded: false, expandedPrevSteps: {}, openSnippets: {},
};

interface Props {
  details: AnalysisDetails;
  setDetails: React.Dispatch<React.SetStateAction<AnalysisDetails>>;
  session: IssueSession;
  currentVersion: IssueVersion;
  effectiveVersionIdx: number;
  setViewingVersionIdx: (index: number) => void;
  versionMenuOpen: boolean;
  setVersionMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  progress: boolean;
  canFollowUp: boolean;
  copiedMode: CopyMode | null;
  handleCopyExport: (mode: CopyMode) => void;
  handleToggleStepCompleted: (id: string) => void;
  handlePrefillQuestion: (text: string) => void;
}

export function AnalysisView({
  details, setDetails, session, currentVersion, effectiveVersionIdx, setViewingVersionIdx, versionMenuOpen,
  setVersionMenuOpen, progress, canFollowUp, copiedMode, handleCopyExport, handleToggleStepCompleted,
  handlePrefillQuestion,
}: Props) {
  const latestVersionIdx = session.versions.length - 1;
  const { resolvedExpanded, expandedPrevSteps, openSnippets } = details;
  const togglePreviousStep = (id: string) => setDetails(prev => ({
    ...prev, expandedPrevSteps: { ...prev.expandedPrevSteps, [id]: !prev.expandedPrevSteps[id] },
  }));
  const selectSnippet = (key: string, ref: CodeRef | null) => setDetails(prev => ({
    ...prev, openSnippets: { ...prev.openSnippets, [key]: ref },
  }));
  return (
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

      <div className="section-header issue-title-row">
        <a
          className="issue-title-link"
          href={session.issueSnapshot.url}
          target="_blank"
          rel="noreferrer"
          title={`${session.issueSnapshot.title} (#${session.issueSnapshot.number})`}
        >
          <span className="issue-title-text">
            {session.issueSnapshot.title} (#{session.issueSnapshot.number})
          </span>
          <IconExternalLink size={11} />
        </a>

        <div className="menu-wrap">
          <button
            className="btn btn-xs"
            type="button"
            aria-label="切换分析版本"
            aria-haspopup="menu"
            aria-expanded={versionMenuOpen}
            onClick={() => setVersionMenuOpen((v) => !v)}
          >
            v{currentVersion.version}
            <IconChevronDown size={11} />
          </button>
          {versionMenuOpen && (
            <div role="menu" className="menu-popover top-anchor">
              {session.versions.map((ver, idx) => (
                <button
                  key={ver.version}
                  type="button"
                  role="menuitem"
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
          const hasAnySnippet = currentVersion.result.steps.some((s) =>
            s.codeRefs.some((r) => Boolean(r.snippet) && r.verified !== false),
          );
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
                {hasAnySnippet ? "点击序号打卡 · 点击代码行就地预览" : "点击序号打卡"}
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
                    aria-pressed={isDone}
                    aria-label={`第 ${idx + 1} 步已完成`}
                    title={isDone ? "取消完成标记" : "标记此步骤已完成"}
                    onClick={() => void handleToggleStepCompleted(step.id)}
                  >
                    {isDone ? <IconCheck size={12} /> : idx + 1}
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
                        togglePreviousStep(step.id)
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
                                selectSnippet(snippetKey, isOpen ? null : ref)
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
                            selectSnippet(snippetKey, null)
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
                          disabled={Boolean(progress) || !canFollowUp}
                          title={!canFollowUp ? "连接本地 Bridge 后可补充背景" : undefined}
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
                    aria-expanded={resolvedExpanded}
                    onClick={() => setDetails(prev => ({ ...prev, resolvedExpanded: !prev.resolvedExpanded }))}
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
  );
}
