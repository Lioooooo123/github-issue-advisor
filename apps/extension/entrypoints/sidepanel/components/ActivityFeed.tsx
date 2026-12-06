import type { ActiveProgressState } from "../session-state.js";
import { IconFileCode } from "../icons.js";

interface Props {
  progress: ActiveProgressState;
  hasVersion: boolean;
}

export function ActivityFeed({
  progress, hasVersion,
}: Props) {
  return (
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

      {!hasVersion && (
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
  );
}
