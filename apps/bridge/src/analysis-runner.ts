import type { AnalysisResult, AnalyzeErrorCode, BridgeLogEntry } from "@issue-advisor/shared";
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
  onDiagnostic?: (event: string, data: Pick<BridgeLogEntry,
    "stage" | "durationMs" | "errorCode" | "message" | "meta"> & { level?: BridgeLogEntry["level"] }) => void;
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
  /** Local diagnostic filtering only. Never include these values in agent input. */
  diagnosticRedactions?: readonly string[];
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
