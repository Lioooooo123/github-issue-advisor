import type { AnalysisResult, AnalyzeErrorCode } from "@issue-advisor/shared";
import type { AgentRuntimeSpec } from "./config.js";

export class AnalysisError extends Error {
  constructor(
    public readonly code: AnalyzeErrorCode,
    message: string,
    public readonly hint?: string,
  ) {
    super(message);
    this.name = "AnalysisError";
  }
}

export interface RunPromptCallbacks {
  onSessionReady?: (readOnlyModeApplied: string | null) => void;
  onPhaseChange?: (message: string) => void;
  onToolActivity?: (activity: {
    title: string;
    kind?: string;
    filePath?: string;
    filesReadCount: number;
  }) => void;
  onRepairing?: (validationError: string) => void;
}

export interface RunPromptParams {
  spec: AgentRuntimeSpec;
  issueKey: string;
  snapshotPath: string;
  promptText: string;
  timeoutMs: number;
  sessionOptions?: Record<string, string>;
  signal?: AbortSignal;
  checkSnapshotAfterPrompt: () => Promise<string | null>;
  callbacks?: RunPromptCallbacks;
}

export interface RunPromptOutput {
  result: AnalysisResult;
  acpSessionId: string | null;
  observedFiles: string[];
  readOnlyModeApplied?: string | null;
  securityWarnings: string[];
}
