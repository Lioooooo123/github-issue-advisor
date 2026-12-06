import type { BridgeHealth, IssueSession } from "@issue-advisor/shared";
import type { RecentIssueSummary } from "../../../utils/storage.js";
import type { BridgeConnectionState, ParsedIssue } from "../session-state.js";
import { IconGear, IconHistory } from "../icons.js";

interface Props {
  connState: BridgeConnectionState;
  health: BridgeHealth | null;
  parsedIssue: ParsedIssue | null;
  session: IssueSession | null;
  historyDisabled: boolean;
  historyMenuOpen: boolean;
  recentIssues: RecentIssueSummary[];
  onSelectIssue: (url: string) => void;
  onDeleteIssue: (key: string) => void;
  onToggleHistory: () => void;
  onToggleSettings: () => void;
}

export function TopBar({
  connState, health, parsedIssue, session, historyDisabled, historyMenuOpen,
  recentIssues, onSelectIssue, onDeleteIssue, onToggleHistory, onToggleSettings,
}: Props) {
  const statusDotClass =
    connState === "connected" ? "ok" : connState === "checking" ? "warn" : "err";

  const activeIssueTitle =
    session?.issueSnapshot.title ||
    (parsedIssue ? `Issue #${parsedIssue.number}` : "GitHub Issue Advisor");
  return (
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
          disabled={historyDisabled}
          aria-haspopup="menu"
          aria-expanded={historyMenuOpen}
          onClick={onToggleHistory}
        >
          <IconHistory size={15} />
        </button>
        {historyMenuOpen && (
          <div role="menu" className="menu-popover top-anchor" style={{ minWidth: 240 }}>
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
                    role="menuitem"
                    className={`menu-item ${item.key === parsedIssue?.key ? "active" : ""}`}
                    onClick={() => onSelectIssue(item.url)}
                  >
                    <strong>
                      {item.key} · v{item.versionCount}
                    </strong>
                    <span className="menu-sub">{item.title}</span>
                  </button>
                  <button type="button" role="menuitem" className="btn btn-xs" aria-label={`删除 ${item.key} 的历史记录`}
                    onClick={() => onDeleteIssue(item.key)}>删除</button>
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
        onClick={onToggleSettings}
      >
        <IconGear size={15} />
      </button>
    </header>
  );
}
