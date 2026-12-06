import type {
  AnalysisResult, AnalyzeErrorCode, BridgeHealth, IssueSession, IssueSnapshot, PresearchCandidate, RepoContext,
  parseGitHubIssueUrl,
} from "@issue-advisor/shared";
import type { ExtensionSettings } from "../../utils/storage.js";

export type ParsedIssue = NonNullable<ReturnType<typeof parseGitHubIssueUrl>>;
export type CopyMode = "markdown" | "agent" | "clarify";
export interface CloneState {
  owner: string;
  repo: string;
  issueKey: string;
  line: string;
  controller: AbortController;
}

export type BridgeConnectionState = "checking" | "connected" | "unreachable" | "unpaired" | "health_error";

export interface UiErrorState {
  runId?: string;
  code: AnalyzeErrorCode | "repo_needs_clone";
  message: string;
  hint?: string;
}

export interface ActiveProgressState {
  runId: string | null;
  stageMessage: string;
  currentFile?: string;
  filesReadCount: number;
  readFiles: string[];
  candidates: PresearchCandidate[];
  startedAt: number;
}

export interface RunAnalysisOptions {
  url: string;
  tabId: number | null;
  cfg: ExtensionSettings;
  existingSession: IssueSession | null;
  supplement: string | null;
  repoModePreference?: "auto" | "issue_only";
  selectedLocalPath?: string;
  forceFreshSnapshot?: boolean;
}

export function formatAgentLabel(label: string): string {
  return label.replace(/\s*(?:\(ACP\)|（CLI 直连）)$/u, "");
}

export function getSelectedAgentName(health: BridgeHealth | null): string {
  if (!health) return "";
  const match = health.agents.find((agent) => agent.id === health.selectedAgentId);
  return match ? formatAgentLabel(match.label) : health.selectedAgentId;
}

export function mergeRunResultIntoSession(
  existing: IssueSession | null,
  payload: {
    runId: string;
    issueSnapshot: IssueSnapshot;
    result: AnalysisResult;
    repoContext: RepoContext;
    acpSessionId: string | null;
    agentId: string;
    supplement: string | null;
  },
): { session: IssueSession; changed: boolean } {
  // B1: Deduplicate strictly by runId
  if (existing?.versions.some((v) => v.runId && v.runId === payload.runId)) {
    return { session: existing, changed: false };
  }

  // B1: Consistent semantics: supplement === null always represents an initial/fresh v1 run;
  // supplement !== null appends a follow-up version onto existing versions.
  const baseVersions = payload.supplement && existing ? existing.versions : [];
  const nextSession: IssueSession = {
    issueSnapshot: payload.supplement && existing ? existing.issueSnapshot : payload.issueSnapshot,
    acpSessionId: payload.acpSessionId,
    completedStepIds: payload.supplement
      ? existing?.completedStepIds?.filter((id) =>
          payload.result.steps.some((step) => step.id === id && step.change !== "modified"))
      : [],
    versions: [
      ...baseVersions,
      {
        version: baseVersions.length + 1,
        runId: payload.runId,
        supplement: payload.supplement,
        result: payload.result,
        repoContext: payload.repoContext,
        createdAt: new Date().toISOString(),
        agentId: payload.agentId,
      },
    ],
  };
  return { session: nextSession, changed: true };
}
