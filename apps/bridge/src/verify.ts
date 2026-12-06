import fs from "node:fs/promises";
import path from "node:path";
import type {
  AnalysisResult,
  CodeRef,
  CodeSnippet,
  ReferencedFile,
  RepoContext,
} from "@issue-advisor/shared";

function stripRootPrefix(absPath: string, root: string): string | null {
  const rel = path.relative(root, absPath);
  if (!rel || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    return rel.split(path.sep).join("/");
  }
  return null;
}

function normalizeRelPath(
  rawPath: string,
  snapshotOriginalRoot: string,
  snapshotRealRoot: string,
): string {
  const cleaned = rawPath.trim().replaceAll("\\", "/").replace(/^`+|`+$/g, "");
  if (path.isAbsolute(cleaned)) {
    const fromReal = stripRootPrefix(cleaned, snapshotRealRoot);
    if (fromReal !== null) return fromReal;
    const fromOrig = stripRootPrefix(cleaned, snapshotOriginalRoot);
    if (fromOrig !== null) return fromOrig;
  }
  return cleaned.replace(/^\.\//, "").replace(/^\/+/, "").split(path.sep).join("/");
}

function hasParentTraversalSegment(relPath: string): boolean {
  return relPath.split("/").some((seg) => seg === "..");
}

function buildGitHubBlobUrl(
  owner: string,
  repo: string,
  commitSha: string | undefined,
  remoteVerified: boolean | undefined,
  relPath: string,
  line?: number | null,
): string | undefined {
  if (!commitSha || remoteVerified === false) return undefined;
  const encodedPath = relPath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const base = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/blob/${encodeURIComponent(commitSha)}/${encodedPath}`;
  return line && line > 0 ? `${base}#L${line}` : base;
}

const SNIPPET_CONTEXT_RADIUS = 3;
const MAX_SNIPPET_LINE_CHARS = 200;

async function readSnapshotFileLines(
  snapshotRealRoot: string,
  relPath: string,
  fileLinesCache: Map<string, string[] | null>,
): Promise<string[] | null> {
  if (!relPath || hasParentTraversalSegment(relPath) || path.isAbsolute(relPath)) {
    return null;
  }

  let lines = fileLinesCache.get(relPath);
  if (lines === undefined) {
    try {
      const candidate = path.resolve(snapshotRealRoot, relPath);
      const real = await fs.realpath(candidate);
      if (real !== snapshotRealRoot && !real.startsWith(`${snapshotRealRoot}${path.sep}`)) {
        fileLinesCache.set(relPath, null);
        return null;
      }
      const stat = await fs.stat(real);
      if (!stat.isFile()) {
        fileLinesCache.set(relPath, null);
        return null;
      }
      const content = await fs.readFile(real, "utf8");
      lines = content.split(/\r?\n/);
      if (lines.at(-1) === "") lines.pop();
      fileLinesCache.set(relPath, lines);
    } catch {
      fileLinesCache.set(relPath, null);
      return null;
    }
  }

  return lines;
}

function buildCodeSnippet(lines: string[], targetLine: number): CodeSnippet | undefined {
  if (lines.length === 0 || !Number.isInteger(targetLine) || targetLine < 1 || targetLine > lines.length) {
    return undefined;
  }
  const startLine = Math.max(1, targetLine - SNIPPET_CONTEXT_RADIUS);
  const endLine = Math.min(lines.length, targetLine + SNIPPET_CONTEXT_RADIUS);
  const slice = lines.slice(startLine - 1, endLine).map((l) =>
    l.length > MAX_SNIPPET_LINE_CHARS ? `${l.slice(0, MAX_SNIPPET_LINE_CHARS)}…` : l,
  );
  return {
    startLine,
    targetLine,
    lines: slice,
  };
}

async function checkFileAndLine(
  snapshotRealRoot: string,
  relPath: string,
  line: number | null | undefined,
  fileLinesCache: Map<string, string[] | null>,
): Promise<{ verified: boolean; snippet?: CodeSnippet }> {
  const lines = await readSnapshotFileLines(snapshotRealRoot, relPath, fileLinesCache);
  if (lines === null) return { verified: false };
  if (line !== undefined && line !== null) {
    const valid = Number.isInteger(line) && line >= 1 && line <= lines.length;
    return {
      verified: valid,
      snippet: valid ? buildCodeSnippet(lines, line) : undefined,
    };
  }
  return { verified: true };
}

/**
 * Verifies every code reference against the isolated git snapshot and attaches
 * clickable GitHub blob #L<line> links and compact verified source snippets.
 */
export async function verifyAndEnrichResult(
  result: AnalysisResult,
  repoContext: RepoContext,
  observedToolFiles: string[],
): Promise<AnalysisResult> {
  if (repoContext.mode === "issue_only" || !repoContext.snapshotPath) {
    return {
      ...result,
      steps: result.steps.map((step) => ({
        ...step,
        codeRefs: step.codeRefs.map((ref) => ({ ...ref, verified: false, snippet: undefined })),
      })),
      referencedFiles: result.referencedFiles.map((f) => ({ ...f, verified: false })),
    };
  }

  const snapshotOriginalRoot = path.resolve(repoContext.snapshotPath);
  const snapshotRealRoot = await fs.realpath(snapshotOriginalRoot).catch(() => snapshotOriginalRoot);
  const fileLinesCache = new Map<string, string[] | null>();

  const verifyCodeRef = async (ref: CodeRef): Promise<CodeRef> => {
    const rawPath = ref.path.trim().replace(/^`+|`+$/g, "");
    const embedded = ref.line == null ? /^(.*)(?::|#L)([1-9]\d*)$/.exec(rawPath) : null;
    const line = ref.line ?? (embedded ? Number(embedded[2]) : null);
    const relPath = normalizeRelPath(embedded?.[1] ?? rawPath, snapshotOriginalRoot, snapshotRealRoot);
    const { verified, snippet } = await checkFileAndLine(
      snapshotRealRoot,
      relPath,
      line,
      fileLinesCache,
    );
    return {
      path: relPath,
      line,
      verified,
      githubUrl: verified
        ? buildGitHubBlobUrl(
            repoContext.owner,
            repoContext.repo,
            repoContext.commitSha,
            repoContext.remoteVerified,
            relPath,
            line,
          )
        : undefined,
      snippet: verified ? snippet : undefined,
    };
  };

  const verifiedSteps = await Promise.all(
    result.steps.map(async (step) => ({
      ...step,
      codeRefs: await Promise.all((step.codeRefs ?? []).map(verifyCodeRef)),
    })),
  );

  // Merge observed ACP tool files first (verified ground truth of what Agent read)
  const refFileMap = new Map<string, ReferencedFile>();
  for (const rawObserved of observedToolFiles) {
    const relPath = normalizeRelPath(rawObserved, snapshotOriginalRoot, snapshotRealRoot);
    const { verified } = await checkFileAndLine(snapshotRealRoot, relPath, null, fileLinesCache);
    if (!verified) continue;
    if (!refFileMap.has(relPath)) {
      refFileMap.set(relPath, {
        path: relPath,
        note: "Agent 分析期间实际查阅",
        verified: true,
        fromToolCall: true,
        githubUrl: buildGitHubBlobUrl(
          repoContext.owner,
          repoContext.repo,
          repoContext.commitSha,
          repoContext.remoteVerified,
          relPath,
        ),
      });
    }
  }

  for (const claimed of result.referencedFiles ?? []) {
    const relPath = normalizeRelPath(claimed.path, snapshotOriginalRoot, snapshotRealRoot);
    const { verified } = await checkFileAndLine(snapshotRealRoot, relPath, null, fileLinesCache);
    const existing = refFileMap.get(relPath);
    if (existing) {
      if (claimed.note?.trim()) {
        existing.note = claimed.note.trim();
      }
    } else {
      refFileMap.set(relPath, {
        path: relPath,
        note: claimed.note?.trim() ?? "",
        verified,
        fromToolCall: false,
        githubUrl: verified
          ? buildGitHubBlobUrl(
              repoContext.owner,
              repoContext.repo,
              repoContext.commitSha,
              repoContext.remoteVerified,
              relPath,
            )
          : undefined,
      });
    }
  }

  return {
    ...result,
    steps: verifiedSteps,
    referencedFiles: Array.from(refFileMap.values()),
  };
}
