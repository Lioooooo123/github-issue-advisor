import type { CopyMode } from "../session-state.js";
import { IconCopy, IconKebab, IconSparkle } from "../icons.js";

interface Props {
  composerRef: React.RefObject<HTMLTextAreaElement | null>;
  composerFocused: boolean;
  setComposerFocused: (focused: boolean) => void;
  supplementText: string;
  setSupplementText: (text: string) => void;
  progress: boolean;
  copiedMode: CopyMode | null;
  moreMenuOpen: boolean;
  setMoreMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  handleSubmitSupplement: () => void;
  handleCopyExport: (mode: CopyMode) => void;
  onReanalyze: (mode: "auto" | "issue_only") => void;
}

export function ComposerFooter({
  composerRef, composerFocused, setComposerFocused, supplementText, setSupplementText,
  progress, copiedMode, moreMenuOpen, setMoreMenuOpen, handleSubmitSupplement,
  handleCopyExport, onReanalyze,
}: Props) {
  return (
    <footer className="composer">
      <div className="composer-row">
        <textarea
          ref={composerRef}
          className="composer-input"
          aria-label="补充背景信息"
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
              aria-label="更多操作"
              aria-haspopup="menu"
              aria-expanded={moreMenuOpen}
              onClick={() => setMoreMenuOpen((v) => !v)}
            >
              <IconKebab size={13} />
            </button>
            {moreMenuOpen && (
              <div role="menu" className="menu-popover">
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  disabled={Boolean(progress)}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onReanalyze("auto");
                  }}
                >
                  重新分析（覆盖为新 v1）
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  disabled={Boolean(progress)}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onReanalyze("issue_only");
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
  );
}
