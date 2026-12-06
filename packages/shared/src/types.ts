import { z } from "zod";

export const REPO_SLUG_REGEX = /^[A-Za-z0-9._-]+$/;

const nullToDefault = (value: unknown) => value === null ? undefined : value;
const defaultText = z.preprocess(nullToDefault, z.string().default(""));
const defaultList = <T extends z.ZodTypeAny>(item: T) => z.preprocess(nullToDefault, z.array(item).default([]));

export const IssueCommentSchema = z.object({
  id: z.string().optional(),
  author: z.string(),
  body: z.string(),
  createdAt: z.string().optional(),
});
export type IssueComment = z.infer<typeof IssueCommentSchema>;

export const IssueSnapshotSchema = z.object({
  key: z.string(), // "owner/repo#123"
  owner: z.string().regex(REPO_SLUG_REGEX),
  repo: z.string().regex(REPO_SLUG_REGEX),
  number: z.number().int().positive(),
  url: z.string().url(),
  title: z.string().min(1),
  body: z.string(),
  labels: defaultList(z.string()),
  comments: z.array(IssueCommentSchema).default([]),
  state: z.string().optional(),
  source: z.enum(["gh", "github_api", "dom"]),
  truncated: z.boolean().default(false),
  capturedAt: z.string(),
});
export type IssueSnapshot = z.infer<typeof IssueSnapshotSchema>;

export const RepoContextSchema = z.object({
  mode: z.enum(["local_snapshot", "cached_clone", "issue_only"]),
  owner: z.string(),
  repo: z.string(),
  sourcePath: z.string().optional(),
  snapshotPath: z.string().optional(),
  branch: z.string().optional(),
  commitSha: z.string().optional(),
  commitShort: z.string().optional(),
  remoteVerified: z.boolean().optional(),
  fetchedAt: z.string().optional(),
  repoSizeKb: z.number().optional(),
});
export type RepoContext = z.infer<typeof RepoContextSchema>;

export const CodeSnippetSchema = z.object({
  startLine: z.number().int().positive(),
  targetLine: z.number().int().positive(),
  lines: z.array(z.string()).max(15),
});
export type CodeSnippet = z.infer<typeof CodeSnippetSchema>;

export const CodeRefSchema = z.object({
  path: z.string().min(1),
  line: z.preprocess(value => {
    const line = typeof value === "string" ? Number(value) : value;
    return typeof line === "number" && line <= 0 ? null : line;
  }, z.number().int().positive().nullable().optional()),
  verified: z.boolean().optional(),
  githubUrl: z.string().optional(),
  snippet: CodeSnippetSchema.optional(),
});
export type CodeRef = z.infer<typeof CodeRefSchema>;

export const ReferencedFileSchema = z.object({
  path: z.string().min(1),
  note: defaultText,
  verified: z.boolean().optional(),
  fromToolCall: z.boolean().optional(),
  githubUrl: z.string().optional(),
});
export type ReferencedFile = z.infer<typeof ReferencedFileSchema>;

export const AnalysisStepSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  codeRefs: defaultList(CodeRefSchema),
  change: z.preprocess(nullToDefault, z.enum(["unchanged", "modified", "added"]).optional()),
  previousText: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
});
export type AnalysisStep = z.infer<typeof AnalysisStepSchema>;

export const RemovedStepSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  reason: defaultText,
});
export type RemovedStep = z.infer<typeof RemovedStepSchema>;

export const OpenQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  whyItMatters: defaultText,
  status: z.enum(["open", "resolved"]).default("open"),
  resolvedBy: z.string().nullable().optional(),
});
export type OpenQuestion = z.infer<typeof OpenQuestionSchema>;

export const AnalysisResultSchema = z.object({
  summary: z.string().min(1),
  referencedFiles: defaultList(ReferencedFileSchema),
  steps: z.array(AnalysisStepSchema).min(1),
  removedSteps: defaultList(RemovedStepSchema),
  openQuestions: defaultList(OpenQuestionSchema),
  changeNote: z.string().nullable().default(null),
  untrustedWarning: z.string().nullable().optional(),
});
export type AnalysisResult = z.infer<typeof AnalysisResultSchema>;

export const IssueVersionSchema = z.object({
  version: z.number().int().positive(),
  runId: z.string().optional(),
  supplement: z.string().nullable(),
  result: AnalysisResultSchema,
  repoContext: RepoContextSchema,
  createdAt: z.string(),
  agentId: z.string().optional(),
});
export type IssueVersion = z.infer<typeof IssueVersionSchema>;

export const IssueSessionSchema = z.object({
  issueSnapshot: IssueSnapshotSchema,
  acpSessionId: z.string().nullable().default(null),
  versions: z.array(IssueVersionSchema).default([]),
  completedStepIds: z.array(z.string()).optional(),
});
export type IssueSession = z.infer<typeof IssueSessionSchema>;

export const PresearchMatchLineSchema = z.object({
  line: z.number().int().positive(),
  text: z.string(),
});
export type PresearchMatchLine = z.infer<typeof PresearchMatchLineSchema>;

export const PresearchCandidateSchema = z.object({
  path: z.string(),
  matchedTerms: z.array(z.string()).default([]),
  sampleLines: z.array(PresearchMatchLineSchema).default([]),
});
export type PresearchCandidate = z.infer<typeof PresearchCandidateSchema>;

export const PresearchResultSchema = z.object({
  terms: z.array(z.string()),
  candidates: z.array(PresearchCandidateSchema),
  topLevelEntries: z.array(z.string()),
  readmeExcerpt: z.string().nullable(),
});
export type PresearchResult = z.infer<typeof PresearchResultSchema>;

export const AgentPresetInfoSchema = z.object({
  presetId: z.string().optional(),
  transport: z.enum(["acp", "cli"]).optional(), // absent on older Bridges
  id: z.string(),
  label: z.string(),
  available: z.boolean(),
  readOnlyVerified: z.boolean(),
  readOnlyNote: z.string(),
  commandPreview: z.string(),
});
export type AgentPresetInfo = z.infer<typeof AgentPresetInfoSchema>;

export const AgentSessionOptionChoiceSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().optional(),
});
export type AgentSessionOptionChoice = z.infer<typeof AgentSessionOptionChoiceSchema>;

export const AgentSessionOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  category: z.string().optional(),
  currentValue: z.string(),
  options: z.array(AgentSessionOptionChoiceSchema),
});
export type AgentSessionOption = z.infer<typeof AgentSessionOptionSchema>;

export function isCliModelId(value: string): boolean {
  return value.length <= 256 && /^[a-zA-Z0-9][a-zA-Z0-9@._:/\[\]-]*$/u.test(value);
}

export const AgentProbeResponseSchema = z.object({
  agentId: z.string(),
  options: z.array(AgentSessionOptionSchema),
  cliModelSuggestions: z.array(z.string()).optional(),
  readOnlyModes: z.array(z.string()),
});
export type AgentProbeResponse = z.infer<typeof AgentProbeResponseSchema>;

export const BridgeLogEntrySchema = z.object({
  ts: z.string(),
  level: z.enum(["info", "warn", "error"]),
  event: z.string(),
  runId: z.string().optional(),
  requestId: z.string().optional(),
  issueKey: z.string().optional(),
  agentId: z.string().optional(),
  stage: z.string().optional(),
  durationMs: z.number().optional(),
  statusCode: z.number().optional(),
  errorCode: z.string().optional(),
  message: z.string().optional(),
  meta: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
});
export type BridgeLogEntry = z.infer<typeof BridgeLogEntrySchema>;

export const BridgeHealthSchema = z.object({
  ok: z.boolean(),
  version: z.string(),
  selectedAgentId: z.string(),
  agents: z.array(AgentPresetInfoSchema),
  agentSessionOptions: z.record(z.record(z.string())).default({}),
  scanRoots: z.array(z.string()),
  repoOverrides: z.record(z.string()),
  configPath: z.string(),
  logPath: z.string().optional(),
  ghAvailable: z.boolean(),
});
export type BridgeHealth = z.infer<typeof BridgeHealthSchema>;

export const RepoCandidateSchema = z.object({
  path: z.string(),
  remoteName: z.string(),
  branch: z.string().optional(),
});
export type RepoCandidate = z.infer<typeof RepoCandidateSchema>;

export const RepoResolveResponseSchema = z.object({
  status: z.enum(["local_hit", "cached_clone", "not_found"]),
  candidates: z.array(RepoCandidateSchema).default([]),
  selectedPath: z.string().optional(),
  cachedPath: z.string().optional(),
  repoSizeKb: z.number().optional(),
  defaultBranch: z.string().optional(),
});
export type RepoResolveResponse = z.infer<typeof RepoResolveResponseSchema>;

export const AnalyzeRequestSchema = z.object({
  issueSnapshot: IssueSnapshotSchema,
  supplement: z.string().trim().min(1).nullable().default(null),
  previousSupplements: z.array(z.string()).default([]),
  previousResult: AnalysisResultSchema.nullable().default(null),
  selectedLocalPath: z.string().optional(),
  repoModePreference: z.enum(["auto", "issue_only"]).default("auto"),
  agentId: z.string().optional(),
});
export type AnalyzeRequest = z.infer<typeof AnalyzeRequestSchema>;

export type AnalyzeErrorCode =
  | "bridge_unreachable"
  | "unauthorized"
  | "agent_not_found"
  | "agent_auth_required"
  | "agent_model_unavailable"
  | "readonly_unverified"
  | "repo_not_found"
  | "analysis_timeout"
  | "analysis_cancelled"
  | "json_repair_failed"
  | "snapshot_dirty"
  | "internal_error";

export type AnalyzeSseEvent =
  | {
      type: "run_started";
      startedAt?: number;
      runId: string;
      issueKey: string;
      agentId: string;
      agentLabel: string;
    }
  | {
      type: "status";
      stage:
        | "resolving_repo"
        | "preparing_snapshot"
        | "presearching"
        | "starting_agent"
        | "analyzing"
        | "repairing"
        | "verifying";
      message: string;
    }
  | {
      type: "repo_resolved";
      repoContext: RepoContext;
    }
  | {
      type: "presearch";
      candidates: PresearchCandidate[];
      terms: string[];
    }
  | {
      type: "tool_activity";
      title: string;
      kind?: string;
      filePath?: string;
      filesReadCount: number;
    }
  | {
      type: "result";
      runId: string;
      result: AnalysisResult;
      repoContext: RepoContext;
      acpSessionId: string | null;
      agentId: string;
      elapsedMs: number;
      supplement?: string | null;
    }
  | {
      type: "error";
      runId?: string;
      code: AnalyzeErrorCode;
      message: string;
      hint?: string;
    };

export function formatIssueKey(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`;
}

export function parseGitHubIssueUrl(
  rawUrl: string,
): { owner: string; repo: string; number: number; key: string; canonicalUrl: string } | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname !== "github.com") return null;
    const match = parsed.pathname.match(/^\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/issues\/(\d+)\/?$/);
    if (!match) return null;
    const [, owner, repo, numStr] = match;
    if (!owner || !repo || !numStr) return null;
    const number = Number.parseInt(numStr, 10);
    if (!Number.isFinite(number) || number <= 0) return null;
    return {
      owner,
      repo,
      number,
      key: formatIssueKey(owner, repo, number),
      canonicalUrl: `https://github.com/${owner}/${repo}/issues/${number}`,
    };
  } catch {
    return null;
  }
}
