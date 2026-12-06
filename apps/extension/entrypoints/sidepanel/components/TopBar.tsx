import type { BridgeHealth, IssueSession } from "@issue-advisor/shared";
import type { RecentIssueSummary } from "../../../utils/storage.js";
import { getSelectedAgentName, type BridgeConnectionState, type ParsedIssue } from "../session-state.js";
import { IconGear, IconHistory } from "../icons.js";

interface Props {
  connState: BridgeConnectionState;
  health: BridgeHealth | null;
  parsedIssue: ParsedIssue | null;
  session: IssueSession | null;
  historyDisabled: boolean;
  historyMenuOpen: boolean;
  settingsOpen: boolean;
  settingsDisabled: boolean;
  recentIssues: RecentIssueSummary[];
  onSelectIssue: (url: string) => void;
  onDeleteIssue: (key: string) => void;
  onToggleHistory: () => void;
  onToggleSettings: () => void;
}

export function TopBar({
  connState, health, parsedIssue, session, historyDisabled, historyMenuOpen,
  settingsOpen, settingsDisabled,
  recentIssues, onSelectIssue, onDeleteIssue, onToggleHistory, onToggleSettings,
}: Props) {
  const statusDotClass =
    connState === "connected" ? "ok" : connState === "checking" ? "warn" : "err";

  const statusLabel =
    connState === "connected"
      ? `Bridge 已连接 · ${getSelectedAgentName(health)}`
      : connState === "checking"
        ? "正在连接本地 Bridge…"
        : connState === "unpaired"
          ? "Bridge 未配对 Token"
          : connState === "health_error"
            ? "Bridge 状态检查未完成"
            : "Bridge 未连接";

  const activeIssueTitle =
    session?.issueSnapshot.title ||
    (parsedIssue ? `Issue #${parsedIssue.number}` : "GitHub Issue Advisor");
  return (
    <header className="topbar">
      <span
        className={`status-dot ${statusDotClass}`}
        role="img"
        aria-label={statusLabel}
        title={statusLabel}
      />
      <div className="topbar-issue">
        {parsedIssue ? (
          <>
            <span className="topbar-key" title={parsedIssue.key}>{parsedIssue.key}</span>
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
          aria-label="最近分析记录"
          disabled={historyDisabled}
          aria-haspopup="menu"
          aria-expanded={historyMenuOpen}
          onClick={onToggleHistory}
        >
          <IconHistory size={15} />
        </button>
        {historyMenuOpen && (
          <div role="menu" className="menu-popover top-anchor history-popover">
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
        className={`icon-btn ${settingsOpen ? "is-active" : ""}`}
        type="button"
        disabled={settingsDisabled}
        aria-pressed={settingsOpen}
        aria-label={settingsOpen ? "返回分析" : "设置"}
        title={settingsOpen ? "返回分析" : "设置"}
        onClick={onToggleSettings}
      >
        <IconGear size={15} />
      </button>
    </header>
  );
}
