import { useEffect, useState } from "react";
import type { ActiveProgressState } from "../session-state.js";

interface Props {
  progress: ActiveProgressState;
  onCancel: () => void;
}

export function PinnedProgressBar({
  progress, onCancel,
}: Props) {
  const [elapsedSec, setElapsedSec] = useState(0);
  const { startedAt } = progress;
  useEffect(() => {
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);
  return (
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
        onClick={onCancel}
      >
        取消
      </button>
    </div>
  );
}
