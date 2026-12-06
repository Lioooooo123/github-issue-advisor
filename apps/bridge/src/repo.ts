import fs from "node:fs/promises";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  REPO_SLUG_REGEX,
  type RepoCandidate,
  type RepoContext,
  type RepoResolveResponse,
} from "@issue-advisor/shared";
import {
  expandHomePath,
  getEmptyCwdDir,
  getReposCacheDir,
  getSnapshotsDir,
  type BridgeConfigFile,
} from "./config.js";

const execFileAsync = promisify(execFile);

const locks = new Map<string, Promise<unknown>>();

async function withLock<T>(key: string, action: () => Promise<T>): Promise<T> {
  const normalized = key.toLowerCase();
  const previous = locks.get(normalized) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(action);
  locks.set(normalized, current);
  try {
    return await current;
  } finally {
    if (locks.get(normalized) === current) locks.delete(normalized);
  }
}

export function normalizeGitHubRemoteUrl(
  rawUrl: string,
): { owner: string; repo: string; slug: string } | null {
  const trimmed = rawUrl.trim();
  // SSH: git@github.com:owner/repo.git or ssh://git@github.com/owner/repo.git
  const sshMatch = trimmed.match(
    /^(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i,
  );
  if (sshMatch?.[1] && sshMatch[2]) {
    const owner = sshMatch[1];
    const repo = sshMatch[2];
    return { owner, repo, slug: `${owner}/${repo}`.toLowerCase() };
  }

  // HTTPS: https://github.com/owner/repo(.git)
  const httpsMatch = trimmed.match(
    /^https?:\/\/(?:[^@]+@)?github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i,
  );
  if (httpsMatch?.[1] && httpsMatch[2]) {
    const owner = httpsMatch[1];
    const repo = httpsMatch[2];
    return { owner, repo, slug: `${owner}/${repo}`.toLowerCase() };
  }

  return null;
}

export function parseGitConfigRemotes(
  gitConfigText: string,
): Array<{ remoteName: string; url: string }> {
  const remotes: Array<{ remoteName: string; url: string }> = [];
  let currentRemote: string | null = null;

  for (const rawLine of gitConfigText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;

    const sectionMatch = line.match(/^\[remote\s+"([^"]+)"\]$/i);
    if (sectionMatch?.[1]) {
      currentRemote = sectionMatch[1];
      continue;
    }
    if (line.startsWith("[")) {
      currentRemote = null;
      continue;
    }
    if (currentRemote) {
      const urlMatch = line.match(/^url\s*=\s*(.+)$/i);
      if (urlMatch?.[1]) {
        remotes.push({ remoteName: currentRemote, url: urlMatch[1].trim() });
      }
    }
  }
  return remotes;
}

async function resolveGitConfigFile(repoDir: string): Promise<string | null> {
  const dotGitPath = path.join(repoDir, ".git");
  try {
    const stat = await fs.stat(dotGitPath);
    if (stat.isDirectory()) {
      return path.join(dotGitPath, "config");
    }
    if (stat.isFile()) {
      // Handle git worktree/submodule `.git` file pointing to gitdir
      const content = await fs.readFile(dotGitPath, "utf8");
      const m = content.match(/^gitdir:\s*(.+)$/m);
      if (m?.[1]) {
        const gitDir = path.resolve(repoDir, m[1].trim());
        const commondirPath = path.join(gitDir, "commondir");
        try {
          const common = (await fs.readFile(commondirPath, "utf8")).trim();
          return path.resolve(gitDir, common, "config");
        } catch {
          return path.join(gitDir, "config");
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function readGitCurrentBranch(repoDir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", repoDir, "rev-parse", "--abbrev-ref", "HEAD"],
      { timeout: 3000 },
    );
    const branch = stdout.trim();
    return branch || undefined;
  } catch {
    return undefined;
  }
}

export class RepoResolver {
  // slug (lowercase "owner/repo") -> RepoCandidate[]
  private index = new Map<string, RepoCandidate[]>();
  private rootsSignature?: string;

  async scanRoots(roots: string[]): Promise<void> {
    const nextIndex = new Map<string, RepoCandidate[]>();
    const visitedDirs = new Set<string>();

    const inspectRepoDir = async (dir: string): Promise<boolean> => {
      const real = await fs.realpath(dir).catch(() => dir);
      if (visitedDirs.has(real)) return false;
      visitedDirs.add(real);

      const gitConfigPath = await resolveGitConfigFile(real);
      if (!gitConfigPath) return false;

      try {
        const content = await fs.readFile(gitConfigPath, "utf8");
        const remotes = parseGitConfigRemotes(content);
        if (remotes.length === 0) return true;
        const branch = await readGitCurrentBranch(real);
        const addedSlugsForDir = new Set<string>();
        for (const r of remotes) {
          const norm = normalizeGitHubRemoteUrl(r.url);
          if (!norm || addedSlugsForDir.has(norm.slug)) continue;
          addedSlugsForDir.add(norm.slug);
          const list = nextIndex.get(norm.slug) ?? [];
          list.push({ path: real, remoteName: r.remoteName, branch });
          nextIndex.set(norm.slug, list);
        }
      } catch {
        // ignore unreadable git config
      }
      return true;
    };

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 2) return;
      const isRepo = await inspectRepoDir(dir);
      if (isRepo) return; // Don't descend inside a git repository

      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        await walk(path.join(dir, entry.name), depth + 1);
      }
    };

    for (const root of roots) {
      if (!root) continue;
      await walk(expandHomePath(root), 0);
    }

    this.index = nextIndex;
    this.rootsSignature = JSON.stringify(roots);
  }

  getCachedRepoDir(owner: string, repo: string): string {
    return path.join(getReposCacheDir(), `${owner}__${repo}`);
  }

  async queryRemoteRepoMetadata(
    owner: string,
    repo: string,
  ): Promise<{ sizeKb?: number; defaultBranch?: string }> {
    try {
      const { stdout } = await execFileAsync(
        "gh",
        ["api", `repos/${owner}/${repo}`, "--jq", "{size: .size, default_branch: .default_branch}"],
        { timeout: 8000 },
      );
      const parsed = JSON.parse(stdout) as { size?: number; default_branch?: string };
      return { sizeKb: parsed.size, defaultBranch: parsed.default_branch };
    } catch {
      return {};
    }
  }

  async resolve(
    owner: string,
    repo: string,
    config: BridgeConfigFile,
  ): Promise<RepoResolveResponse> {
    if (!REPO_SLUG_REGEX.test(owner) || !REPO_SLUG_REGEX.test(repo)) {
      throw new Error("Invalid repository owner or name");
    }

    const slug = `${owner}/${repo}`.toLowerCase();
    const candidates: RepoCandidate[] = [];

    // 1. Check explicit repoOverrides first (case-insensitive match)
    for (const [overrideSlug, overridePath] of Object.entries(config.repoOverrides ?? {})) {
      if (overrideSlug.toLowerCase() === slug) {
        try {
          const real = await fs.realpath(expandHomePath(overridePath));
          const stat = await fs.stat(real);
          if (stat.isDirectory()) {
            const branch = await readGitCurrentBranch(real);
            candidates.push({ path: real, remoteName: "override", branch });
          }
        } catch {
          // ignore invalid override path
        }
      }
    }

    // 2. Check local scan index (scan lazily, rescan once on miss)
    const needsScan = this.rootsSignature !== JSON.stringify(config.scanRoots);
    if (needsScan) {
      await this.scanRoots(config.scanRoots);
    }
    let indexed = this.index.get(slug) ?? [];
    const stillPresent = await Promise.all(indexed.map(c => fs.stat(path.join(c.path, ".git")).then(() => true, () => false)));
    if (stillPresent.includes(false) || (!needsScan && !indexed.length && !candidates.length && config.scanRoots.length)) {
      await this.scanRoots(config.scanRoots);
      indexed = this.index.get(slug) ?? [];
    }

    for (const c of indexed) {
      if (!candidates.some((existing) => existing.path === c.path)) {
        candidates.push(c);
      }
    }

    if (candidates.length > 0) {
      return {
        status: "local_hit",
        candidates,
        selectedPath: candidates[0]?.path,
      };
    }

    // 3. Check cached clone directory
    const cachedPath = this.getCachedRepoDir(owner, repo);
    try {
      const gitStat = await fs.stat(path.join(cachedPath, ".git"));
      if (gitStat.isDirectory() || gitStat.isFile()) {
        const branch = await readGitCurrentBranch(cachedPath);
        return {
          status: "cached_clone",
          candidates: [],
          cachedPath,
          defaultBranch: branch,
        };
      }
    } catch {
      // not cached yet
    }

    // 4. Not found locally: query size so UI can warn if >500MB before cloning
    const meta = await this.queryRemoteRepoMetadata(owner, repo);
    return {
      status: "not_found",
      candidates: [],
      repoSizeKb: meta.sizeKb,
      defaultBranch: meta.defaultBranch,
    };
  }
}

async function resolveRemoteRefAndSha(
  repoDir: string,
  preferredRemoteName?: string,
): Promise<{ refName: string; sha: string; remoteVerified: boolean }> {
  const remoteOrder: string[] = [];
  if (preferredRemoteName && preferredRemoteName !== "override") {
    remoteOrder.push(preferredRemoteName);
  }
  for (const fallback of ["upstream", "origin"]) {
    if (!remoteOrder.includes(fallback)) remoteOrder.push(fallback);
  }

  for (const remote of remoteOrder) {
    // 1. Try symbolic-ref refs/remotes/<remote>/HEAD
    try {
      const { stdout: refOut } = await execFileAsync(
        "git",
        ["-c", "core.fsmonitor=false", "-C", repoDir, "symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`],
        { timeout: 3000 },
      );
      const refName = refOut.trim();
      if (refName) {
        const { stdout: shaOut } = await execFileAsync(
          "git",
          ["-c", "core.fsmonitor=false", "-C", repoDir, "rev-parse", refName],
          { timeout: 3000 },
        );
        const sha = shaOut.trim();
        if (sha) {
          return { refName: refName.replace(/^[^/]+\//, ""), sha, remoteVerified: true };
        }
      }
    } catch {
      // fall through to common default branches on this remote
    }

    // 2. Try explicit remote branches refs/remotes/<remote>/main or master
    for (const defaultBranch of ["main", "master"]) {
      try {
        const fullRef = `refs/remotes/${remote}/${defaultBranch}`;
        const { stdout: shaOut } = await execFileAsync(
          "git",
          ["-c", "core.fsmonitor=false", "-C", repoDir, "rev-parse", "--verify", fullRef],
          { timeout: 3000 },
        );
        const sha = shaOut.trim();
        if (sha) {
          return { refName: defaultBranch, sha, remoteVerified: true };
        }
      } catch {
        // try next
      }
    }
  }

  // Fallback to local HEAD: mark remoteVerified = false so we do not emit broken GitHub blob URLs (M5)
  const { stdout: shaOut } = await execFileAsync(
    "git",
    ["-c", "core.fsmonitor=false", "-C", repoDir, "rev-parse", "HEAD"],
    { timeout: 3000 },
  );
  const sha = shaOut.trim();
  const branch = (await readGitCurrentBranch(repoDir)) ?? "HEAD";
  return { refName: branch, sha, remoteVerified: false };
}

export async function verifySnapshotClean(
  snapshotPath: string,
): Promise<{ clean: boolean; dirtyFiles: string[] }> {
  try {
    // M4: guard against malicious core.fsmonitor and inspect ignored + untracked files too
    const { stdout } = await execFileAsync(
      "git",
      [
        "-c",
        "core.fsmonitor=false",
        "-C",
        snapshotPath,
        "status",
        "--porcelain",
        "--ignored",
        "--untracked-files=all",
      ],
      { timeout: 5000 },
    );
    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return { clean: lines.length === 0, dirtyFiles: lines };
  } catch {
    return { clean: false, dirtyFiles: ["(git status failed)"] };
  }
}

export async function discardSnapshot(snapshotPath: string): Promise<void> {
  const snapshotsRoot = path.resolve(getSnapshotsDir());
  const target = path.resolve(snapshotPath);
  if (!target.startsWith(`${snapshotsRoot}${path.sep}`)) {
    throw new Error("Refusing to delete path outside snapshots directory");
  }
  await fs.rm(target, { recursive: true, force: true });
}

/**
 * Creates or reuses an isolated read-only git snapshot scoped to a specific issue (`__<issueNumber>`)
 * so concurrent runs on different issues of the same repo never collide (H2).
 */
interface SnapshotOptions {
  owner: string;
  repo: string;
  issueNumber: number;
  sourcePath: string;
  mode: "local_snapshot" | "cached_clone";
  remoteName?: string;
  activeSnapshotPaths?: Set<string>;
}

export async function prepareIsolatedSnapshot(params: SnapshotOptions): Promise<RepoContext> {
  const prepare = () => prepareSnapshot(params);
  return params.mode === "cached_clone"
    ? withLock(`repo:${params.owner}/${params.repo}`, prepare)
    : prepare();
}

async function prepareSnapshot(params: SnapshotOptions): Promise<RepoContext> {
  const { owner, repo, issueNumber, sourcePath, mode, remoteName } = params;

  // For cached clones, silently try a fast 10s shallow fetch before snapshotting
  if (mode === "cached_clone") {
    try {
      await execFileAsync(
        "git",
        ["-c", "core.fsmonitor=false", "-C", sourcePath, "fetch", "--depth", "1", "origin"],
        { timeout: 10_000 },
      );
      await execFileAsync(
        "git",
        ["-c", "core.fsmonitor=false", "-C", sourcePath, "reset", "--hard", "FETCH_HEAD"],
        { timeout: 5_000 },
      );
    } catch {
      // Non-fatal: silently keep existing cached snapshot
    }
  }

  const { refName, sha, remoteVerified } = await resolveRemoteRefAndSha(
    sourcePath,
    mode === "cached_clone" ? "origin" : remoteName,
  );
  const shaShort = sha.slice(0, 12);
  // Scope snapshot exclusively to this issue number so concurrent runs never delete each other's cwd
  const snapshotPath = path.join(
    getSnapshotsDir(),
    `${owner}__${repo}@${shaShort}__${issueNumber}`.toLowerCase(),
  );

  await withLock(snapshotPath, async () => {
    let reuse = false;
    try {
      const stat = await fs.stat(path.join(snapshotPath, ".git"));
      if (stat.isDirectory() || stat.isFile()) {
        const cleanCheck = await verifySnapshotClean(snapshotPath);
        if (cleanCheck.clean) {
          reuse = true;
        } else {
          await discardSnapshot(snapshotPath);
        }
      }
    } catch {
      // snapshot does not exist yet
    }

    if (!reuse) {
      await fs.rm(snapshotPath, { recursive: true, force: true });
      // Use --no-hardlinks for cached clones so re-cloning cache never breaks snapshot objects
      const cloneArgs =
        mode === "cached_clone"
          ? ["clone", "--no-hardlinks", "--no-checkout", sourcePath, snapshotPath]
          : ["clone", "--shared", "--no-checkout", sourcePath, snapshotPath];
      await execFileAsync("git", cloneArgs, { timeout: 30_000 });
      await execFileAsync(
        "git",
        ["-c", "core.fsmonitor=false", "-C", snapshotPath, "checkout", "--detach", sha],
        { timeout: 30_000 },
      );
    }

    const now = new Date();
    await fs.utimes(snapshotPath, now, now);
    params.activeSnapshotPaths?.add(snapshotPath);
  });
  await pruneSnapshots(params.activeSnapshotPaths, 20, snapshotPath).catch(() => {});

  return {
    mode,
    owner,
    repo,
    sourcePath,
    snapshotPath,
    branch: refName,
    commitSha: sha,
    commitShort: sha.slice(0, 7),
    remoteVerified: mode === "cached_clone" ? true : remoteVerified,
    fetchedAt: new Date().toISOString(),
  };
}

export async function pruneSnapshots(activeSnapshotPaths = new Set<string>(), maxSnapshots = 20, justPrepared?: string): Promise<void> {
  const root = getSnapshotsDir();
  const entries = await fs.readdir(root, { withFileTypes: true });
  const snapshots = await Promise.all(entries.map(async entry => {
    const match = /^(.+__.+)@[a-f0-9]+__(\d+)$/i.exec(entry.name);
    if (!entry.isDirectory() || !match) return null;
    const dir = path.join(root, entry.name);
    const stat = await fs.stat(dir).catch(() => null);
    return stat && {dir, issue: (match[1] + "#" + match[2]).toLowerCase(), time: stat.mtimeMs};
  }));
  const sorted = snapshots.filter(s => s !== null).sort((a, b) => b.time - a.time || b.dir.localeCompare(a.dir));
  const protectedPath = (dir: string) => dir.toLowerCase() === justPrepared?.toLowerCase() ||
    [...activeSnapshotPaths].some(active => path.resolve(active).toLowerCase() === dir.toLowerCase());
  let remaining = maxSnapshots - sorted.filter(s => protectedPath(s.dir)).length;
  const seen = new Set<string>();
  for (const snapshot of sorted) {
    const superseded = seen.has(snapshot.issue);
    seen.add(snapshot.issue);
    if (protectedPath(snapshot.dir)) continue;
    if (!superseded && remaining > 0) {
      remaining--;
      continue;
    }
    await withLock(snapshot.dir, async () => {
      const current = await fs.stat(snapshot.dir).catch(() => null);
      if (current?.mtimeMs === snapshot.time && !protectedPath(snapshot.dir)) await discardSnapshot(snapshot.dir);
    });
  }
}

export function buildIssueOnlyRepoContext(owner: string, repo: string): RepoContext {
  return {
    mode: "issue_only",
    owner,
    repo,
    snapshotPath: getEmptyCwdDir(),
  };
}

interface CloneOptions {
  owner: string;
  repo: string;
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
}

export function cloneRepoToCache(params: CloneOptions): Promise<{ cachedPath: string; branch?: string }> {
  return withLock(`repo:${params.owner}/${params.repo}`, () => cloneToCache(params));
}

async function cloneToCache(params: CloneOptions) {
  if (params.signal?.aborted) throw new Error("Clone cancelled");
  const { owner, repo, signal, onProgress } = params;
  if (!REPO_SLUG_REGEX.test(owner) || !REPO_SLUG_REGEX.test(repo)) {
    throw new Error("Invalid repository owner or name");
  }

  const cachedPath = path.join(getReposCacheDir(), `${owner}__${repo}`);
  await fs.rm(cachedPath, { recursive: true, force: true });

  const runClone = (cmd: string, args: string[]) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(cmd, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
      let stderrTail = "";

      const onAbort = () => {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 2000).unref();
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          reject(new Error("Clone cancelled"));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const handleChunk = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stderrTail = (stderrTail + text).slice(-1000);
        for (const line of text.split(/[\r\n]+/)) {
          const trimmed = line.trim();
          if (trimmed && onProgress) onProgress(trimmed);
        }
      };

      child.stdout.on("data", handleChunk);
      child.stderr.on("data", handleChunk);
      child.on("error", (err) => {
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      });
      child.on("close", (code) => {
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) {
          reject(new Error("Clone cancelled"));
        } else if (code === 0) {
          resolve();
        } else {
          reject(new Error(`${cmd} exited with code ${code}: ${stderrTail.trim()}`));
        }
      });
    });

  try {
    await runClone("gh", [
      "repo",
      "clone",
      `${owner}/${repo}`,
      cachedPath,
      "--",
      "--depth",
      "1",
      "--single-branch",
      "--progress",
    ]);
  } catch (err) {
    if (signal?.aborted) throw err;
    await fs.rm(cachedPath, { recursive: true, force: true });
    await runClone("git", [
      "clone",
      "--depth",
      "1",
      "--single-branch",
      "--progress",
      `https://github.com/${owner}/${repo}.git`,
      cachedPath,
    ]);
  }

  const branch = await readGitCurrentBranch(cachedPath);
  return { cachedPath, branch };
}
