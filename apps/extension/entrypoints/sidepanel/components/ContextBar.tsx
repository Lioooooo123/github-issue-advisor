import { useMemo } from "react";
import type { IssueSession, IssueVersion, RepoResolveResponse } from "@issue-advisor/shared";
import type { ExtensionSettings } from "../../../utils/storage.js";
import { IconChevronDown, IconChevronRight, IconFileCode, IconGitBranch, IconIssueOpened } from "../icons.js";

interface Props {
  session: IssueSession;
  currentVersion: IssueVersion;
  repoInfo: RepoResolveResponse | null;
  settings: ExtensionSettings | null;
  contextExpanded: boolean;
  setContextExpanded: React.Dispatch<React.SetStateAction<boolean>>;
  handleSelectLocalCandidate: (path: string) => void;
}

export function ContextBar({
  session, currentVersion, repoInfo, settings, contextExpanded, setContextExpanded,
  handleSelectLocalCandidate,
}: Props) {
  const contextSummaryLine = useMemo(() => {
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
  );
}
