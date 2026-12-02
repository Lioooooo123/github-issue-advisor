import fs from "node:fs/promises";
import path from "node:path";
import type {
  AnalysisResult,
  CodeRef,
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
  const cleaned = rawPath.trim().replace(/^`+|`+$/g, "");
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

async function checkFileAndLine(
  snapshotRealRoot: string,
  relPath: string,
  line: number | null | undefined,
  lineCountCache: Map<string, number | null>,
): Promise<boolean> {
  if (!relPath || hasParentTraversalSegment(relPath) || path.isAbsolute(relPath)) {
    return false;
  }

  let lineCount = lineCountCache.get(relPath);
  if (lineCount === undefined) {
    try {
      const candidate = path.resolve(snapshotRealRoot, relPath);
      const real = await fs.realpath(candidate);
      if (real !== snapshotRealRoot && !real.startsWith(`${snapshotRealRoot}${path.sep}`)) {
        lineCountCache.set(relPath, null);
        return false;
      }
      const stat = await fs.stat(real);
      if (!stat.isFile()) {
        lineCountCache.set(relPath, null);
        return false;
      }
      const content = await fs.readFile(real, "utf8");
      lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;
      lineCountCache.set(relPath, lineCount);
    } catch {
      lineCountCache.set(relPath, null);
      return false;
    }
  }

  if (lineCount === null) return false;
  if (line !== undefined && line !== null) {
    return Number.isInteger(line) && line >= 1 && line <= Math.max(1, lineCount);
  }
  return true;
}

/**
 * Verifies every code reference against the isolated git snapshot and attaches
 * clickable GitHub blob #L<line> links for verified entries (when backed by a verified remote SHA).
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
        codeRefs: step.codeRefs.map((ref) => ({ ...ref, verified: false })),
      })),
      referencedFiles: result.referencedFiles.map((f) => ({ ...f, verified: false })),
    };
  }

  const snapshotOriginalRoot = path.resolve(repoContext.snapshotPath);
  const snapshotRealRoot = await fs.realpath(snapshotOriginalRoot).catch(() => snapshotOriginalRoot);
  const lineCountCache = new Map<string, number | null>();

  const verifyCodeRef = async (ref: CodeRef): Promise<CodeRef> => {
    const relPath = normalizeRelPath(ref.path, snapshotOriginalRoot, snapshotRealRoot);
    const verified = await checkFileAndLine(snapshotRealRoot, relPath, ref.line, lineCountCache);
    return {
      path: relPath,
      line: ref.line ?? null,
      verified,
      githubUrl: verified
        ? buildGitHubBlobUrl(
            repoContext.owner,
            repoContext.repo,
            repoContext.commitSha,
            repoContext.remoteVerified,
            relPath,
            ref.line,
          )
        : undefined,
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
    const verified = await checkFileAndLine(snapshotRealRoot, relPath, null, lineCountCache);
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
    const verified = await checkFileAndLine(snapshotRealRoot, relPath, null, lineCountCache);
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
