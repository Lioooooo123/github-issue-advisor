import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agent, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { FIXED_EXTENSION_ID, type BridgeLogEntry, type IssueSnapshot } from "@issue-advisor/shared";
import { AcpClientPool, decideReadOnlyPermission } from "../acp-client.js";
import {
  getConfigPath, getSnapshotsDir, getBuiltinAgentSpecs,
  detectExistingDefaultRoots,
  expandHomePath,
  getAllAgentSpecs,
  loadOrCreateConfig,
  type BridgeConfigFile,
} from "../config.js";
import { fetchIssueViaRest } from "../issue.js";
import { runPresearch } from "../presearch.js";
import {
  pruneSnapshots,
  RepoResolver,
  normalizeGitHubRemoteUrl,
  parseGitConfigRemotes,
  prepareIsolatedSnapshot,
  verifySnapshotClean,
} from "../repo.js";
import { startBridgeServer, type BridgeServerHandle } from "../server.js";
import * as verification from "../verify.js";
import { verifyAndEnrichResult } from "../verify.js";

const execFileAsync = promisify(execFile);

async function createSampleGitRepo(dir: string): Promise<string> {
  await fs.mkdir(path.join(dir, "src/auth"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "README.md"),
    "# Sample Auth App\nHandles session storage and login endpoints.\n",
  );
  await fs.writeFile(
    path.join(dir, "src/auth/session.ts"),
    [
      "export const sessions = new Map<string, string>();",
      "export function getSession(id: string) {",
      "  const val = sessions.get(id);",
      "  if (!val) throw new Error('SessionNotFoundError');",
      "  return val;",
      "}",
    ].join("\n") + "\n",
  );
  await fs.writeFile(path.join(dir, "src/a..b.ts"), "export const ok = true;\n");
  await execFileAsync("git", ["init", "-b", "main"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: dir });
  await execFileAsync("git", ["remote", "add", "origin", "git@github.com:forkuser/sample-app.git"], {
    cwd: dir,
  });
  await execFileAsync(
    "git",
    ["remote", "add", "upstream", "https://github.com/acme/sample-app.git"],
    { cwd: dir },
  );
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: dir });
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: dir });
  const sha = stdout.trim();
  // Create upstream remote ref pointing to this commit so remoteVerified=true
  await execFileAsync("git", ["update-ref", "refs/remotes/upstream/main", sha], { cwd: dir });
  await execFileAsync(
    "git",
    ["symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/main"],
    { cwd: dir },
  );
  return sha;
}

async function parseSseEvents(response: Response): Promise<Array<{ event: string; data: unknown }>> {
  const text = await response.text();
  const events: Array<{ event: string; data: unknown }> = [];
  for (const block of text.split(/\n\n+/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let eventName = "message";
    let dataStr = "";
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      if (line.startsWith("data:")) dataStr += line.slice(5).trim();
    }
    if (dataStr) {
      events.push({ event: eventName, data: JSON.parse(dataStr) });
    }
  }
  return events;
}

function makeIssue(number: number, keySuffix = ""): IssueSnapshot {
  return {
    key: `acme/sample-app#${number}${keySuffix}`,
    owner: "acme",
    repo: "sample-app",
    number,
    url: `https://github.com/acme/sample-app/issues/${number}`,
    title: `Login throws SessionNotFoundError #${number}`,
    body: "Seeing `SessionNotFoundError` in `src/auth/session.ts`.",
    labels: ["bug"],
    comments: [],
    source: "gh",
    truncated: false,
    capturedAt: new Date().toISOString(),
  };
}

describe("Bridge unit tests", () => {
  let tmpRoot: string;
  let prevHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "issue-advisor-bridge-test-"));
    prevHome = process.env.ISSUE_ADVISOR_HOME;
    process.env.ISSUE_ADVISOR_HOME = path.join(tmpRoot, "advisor-home");
  });

  afterEach(async () => {
    if (prevHome === undefined) {
      delete process.env.ISSUE_ADVISOR_HOME;
    } else {
      process.env.ISSUE_ADVISOR_HOME = prevHome;
    }
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("waits for a disconnected analysis to finish before firing idle shutdown once", async () => {
    const config = await loadOrCreateConfig();
    let finishResolve!: () => void;
    const pending = new Promise<void>(resolve => { finishResolve = resolve; });
    const resolver = vi.spyOn(RepoResolver.prototype, "resolve").mockImplementation(async () => {
      await pending;
      return { status: "not_found", candidates: [] };
    });
    const onIdle = vi.fn();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const bridge = await startBridgeServer({ config, port: 0, token: "test", idleExitMs: 100, onIdle });
    try {
      const response = await fetch(`http://127.0.0.1:${bridge.port}/api/analyze`, {
        method: "POST", headers: { authorization: "Bearer test" },
        body: JSON.stringify({ issueSnapshot: makeIssue(1) }),
      });
      expect(response.status).toBe(200);
      await response.body!.cancel();
      await vi.advanceTimersByTimeAsync(500);
      expect(onIdle).not.toHaveBeenCalled();
      finishResolve();
      await pending;
      await vi.advanceTimersByTimeAsync(99);
      expect(onIdle).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      expect(onIdle).toHaveBeenCalledOnce();
    } finally {
      finishResolve();
      await bridge.close();
      vi.useRealTimers();
      resolver.mockRestore();
    }
  });

  it("leaves malformed config untouched and preserves external edits during HTTP updates", async () => {
    await loadOrCreateConfig();
    const file = getConfigPath();
    await fs.writeFile(file, "{broken");
    await expect(loadOrCreateConfig()).rejects.toThrow(file);
    expect(await fs.readFile(file, "utf8")).toBe("{broken");
    await fs.writeFile(file, "{}");
    const bridge = await startBridgeServer({port: 0, token: "test"});
    try {
      const edited = {scanRoots: ["~/workspace"], repoOverrides: {"a/b": "~/workspace/a"},
        customAgents: {local: {label: "Local", command: "agent", args: ["--acp"]}}, userNote: "keep"};
      await fs.writeFile(file, JSON.stringify(edited));
      const results = await Promise.all(["opencode", "devin"].map(selectedAgentId =>
        fetch('http://127.0.0.1:' + bridge.port + '/api/config', {method: "PUT", headers: {authorization: "Bearer test"},
          body: JSON.stringify({selectedAgentId, agentSessionOptions: {model: "example"}})})));
      expect(results.map(r => r.status)).toEqual([200, 200]);
      expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({...edited,
        agentSessionOptions: {opencode: {model: "example"}, devin: {model: "example"}}});
    } finally { await bridge.close(); }
  });

  it("keeps the ten newest REST comments when the final page has only one", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async url => {
      const page = new URL(String(url)).searchParams.get("page");
      if (!page) return Response.json({title: "Issue", comments: 61});
      const ids = page === "3" ? [61] : Array.from({length: 30}, (_, i) => 31 + i);
      return Response.json(ids.map(id => ({id, body: "comment " + id})));
    });
    try {
      const issue = await fetchIssueViaRest("a", "b", 1);
      expect(issue.comments.map(c => c.id)).toEqual(Array.from({length: 10}, (_, i) => String(i + 52)));
      expect(issue.truncated).toBe(true);
    } finally {
      fetch.mockRestore();
    }
  });

  it("resolves bare filenames and provides CLI matches with surrounding lines", async () => {
    const dir = path.join(tmpRoot, "source");
    await createSampleGitRepo(dir);
    const issue = {...makeIssue(1), title: "session.ts", body: "getSession"};
    const result = await runPresearch(dir, issue, []);
    expect(result.candidates[0]).toMatchObject({path: "src/auth/session.ts", matchedTerms: expect.arrayContaining(["session.ts"]),
      sampleLines: expect.arrayContaining([{line: 3, text: expect.stringContaining("sessions.get")}])});
    const verified = await verifyAndEnrichResult({summary: "x", steps: [{id: "s", text: "x",
      codeRefs: ["src\\auth\\session.ts:2", "src/auth/session.ts#L2"].map(path => ({path}))}],
      referencedFiles: [], openQuestions: [], removedSteps: [], changeNote: null},
      {mode: "local_snapshot", owner: "a", repo: "b", snapshotPath: dir}, []);
    expect(verified.steps[0]?.codeRefs.map(r => [r.path,r.line,r.verified])).toEqual(
      Array(2).fill(["src/auth/session.ts", 2, true]));
  });

  it("rescans when a local repo moves or scan roots change", async () => {
    const dir = path.join(tmpRoot, "one");
    await createSampleGitRepo(dir);
    const resolver = new RepoResolver();
    vi.spyOn(resolver, "queryRemoteRepoMetadata").mockResolvedValue({});
    const cfg = {...await loadOrCreateConfig(), scanRoots: [tmpRoot]};
    const resolve = () => resolver.resolve("acme","sample-app",cfg);
    expect((await resolve()).selectedPath).toBe(await fs.realpath(dir));
    const moved = path.join(tmpRoot, "two");
    await fs.rename(dir, moved);
    expect((await resolve()).selectedPath).toBe(await fs.realpath(moved));
    cfg.scanRoots = [];
    expect((await resolve()).status).toBe("not_found");
  });

  it("prunes superseded and excess snapshots while preserving active paths", async () => {
    await loadOrCreateConfig();
    const root = getSnapshotsDir();
    const names = ["a__b@aaaaaaa__1", "a__b@bbbbbbb__1", "a__b@ccccccc__1", "a__b@ddddddd__2", "a__b@eeeeeee__3"];
    for (const [i, name] of names.entries()) {
      const dir = path.join(root,name);
      await fs.mkdir(dir);
      await fs.utimes(dir, 100 + i, 100 + i);
    }
    await pruneSnapshots(new Set([path.join(root,names[0]!)]), 3);
    expect((await fs.readdir(root)).sort()).toEqual([names[0],names[3],names[4]]);
  });

  it.each(["initialize", "probe"])("replaces a hung %s transport on the next probe", async phase => {
    let starts = 0;
    const pool = new AcpClientPool({initializeTimeoutMs: 100, probeTimeoutMs: 100, transportFactory: () => {
      const hang = ++starts === 1;
      return {target: agent({name: "test"})
        .onRequest(methods.agent.initialize, async () => {
          if (hang && phase === "initialize") await new Promise(() => {});
          return {protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}};
        })
        .onRequest(methods.agent.session.new, async () => {
          if (hang && phase === "probe") await new Promise(() => {});
          return {sessionId: "probe"};
        })};
    }});
    try {
      const spec = getBuiltinAgentSpecs()[0]!;
      await expect(pool.probeAgentOptions(spec)).rejects.toThrow();
      await expect(pool.probeAgentOptions(spec)).resolves.toMatchObject({agentId: spec.id});
      expect(starts).toBe(2);
    } finally { pool.disposeAll(); }
  });

  it("normalizes SSH/HTTPS GitHub remote URLs and resolves fork upstream SHA over origin (M5)", async () => {
    expect(normalizeGitHubRemoteUrl("git@github.com:Acme/Web-App.git")?.slug).toBe("acme/web-app");
    expect(normalizeGitHubRemoteUrl("https://github.com/Acme/Web-App/")?.slug).toBe("acme/web-app");
    expect(normalizeGitHubRemoteUrl("https://gitlab.com/acme/web-app.git")).toBeNull();

    const parsed = parseGitConfigRemotes(`
[remote "origin"]
  url = git@github.com:forkuser/sample-app.git
[remote "upstream"]
  url = https://github.com/acme/sample-app.git
`);
    expect(parsed).toHaveLength(2);

    const workspaceDir = path.join(tmpRoot, "workspace");
    const repoDir = path.join(workspaceDir, "sample-app");
    const upstreamSha = await createSampleGitRepo(repoDir);

    // Add an extra fork-only commit on origin/main
    await fs.writeFile(path.join(repoDir, "fork-only.txt"), "fork change\n");
    await execFileAsync("git", ["add", "fork-only.txt"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "fork commit"], { cwd: repoDir });
    const { stdout: forkShaOut } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });
    const forkSha = forkShaOut.trim();
    await execFileAsync("git", ["update-ref", "refs/remotes/origin/main", forkSha], { cwd: repoDir });
    await execFileAsync(
      "git",
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      { cwd: repoDir },
    );

    const resolver = new RepoResolver();
    const cfg: BridgeConfigFile = {
      port: 0,
      selectedAgentId: "opencode",
      scanRoots: [workspaceDir],
      repoOverrides: {},
      customAgents: {},
      initialTimeoutMs: 10_000,
      followUpTimeoutMs: 10_000,
    };

    const res = await resolver.resolve("acme", "sample-app", cfg);
    expect(res.status).toBe("local_hit");
    expect(res.candidates[0]?.remoteName).toBe("upstream");

    // Snapshot MUST pick upstreamSha, NOT forkSha!
    const snap = await prepareIsolatedSnapshot({
      owner: "acme",
      repo: "sample-app",
      issueNumber: 10,
      sourcePath: res.candidates[0]!.path,
      mode: "local_snapshot",
      remoteName: res.candidates[0]!.remoteName,
    });
    expect(snap.commitSha).toBe(upstreamSha);
    expect(snap.remoteVerified).toBe(true);
  });

  it("isolates snapshots per issue and detects untracked/ignored dirty files (H2, M4)", async () => {
    const repoDir = path.join(tmpRoot, "live-repo");
    const sha = await createSampleGitRepo(repoDir);
    await fs.writeFile(path.join(repoDir, ".gitignore"), "*.ignored\n");
    await execFileAsync("git", ["add", ".gitignore"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "add gitignore"], { cwd: repoDir });
    const { stdout: newSha } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });
    await execFileAsync("git", ["update-ref", "refs/remotes/upstream/main", newSha.trim()], {
      cwd: repoDir,
    });

    await fs.writeFile(path.join(repoDir, "UNCOMMITTED.txt"), "secret draft\n");

    const ctx1 = await prepareIsolatedSnapshot({
      owner: "acme",
      repo: "sample-app",
      issueNumber: 1,
      sourcePath: repoDir,
      mode: "local_snapshot",
      remoteName: "upstream",
    });
    const ctx2 = await prepareIsolatedSnapshot({
      owner: "acme",
      repo: "sample-app",
      issueNumber: 2,
      sourcePath: repoDir,
      mode: "local_snapshot",
      remoteName: "upstream",
    });

    expect(ctx1.snapshotPath).not.toBe(ctx2.snapshotPath);
    expect(ctx1.commitSha).not.toBe(sha);
    await expect(fs.stat(path.join(ctx1.snapshotPath!, "UNCOMMITTED.txt"))).rejects.toThrow();

    // Writing an ignored file into snapshot 1 must still be caught by verifySnapshotClean (M4)
    await fs.writeFile(path.join(ctx1.snapshotPath!, "secret.ignored"), "dirty");
    expect((await verifySnapshotClean(ctx1.snapshotPath!)).clean).toBe(false);
    // Snapshot 2 stays completely clean
    expect((await verifySnapshotClean(ctx2.snapshotPath!)).clean).toBe(true);
  });

  it("verifies real code refs including filenames with `..`, blocks traversal, and respects remoteVerified", async () => {
    const repoDir = path.join(tmpRoot, "verify-repo");
    const sha = await createSampleGitRepo(repoDir);
    const ctx = await prepareIsolatedSnapshot({
      owner: "acme",
      repo: "sample-app",
      issueNumber: 3,
      sourcePath: repoDir,
      mode: "local_snapshot",
      remoteName: "upstream",
    });

    const verified = await verifyAndEnrichResult(
      {
        summary: "ok",
        referencedFiles: [{ path: "does/not/exist.ts", note: "hallucinated" }],
        steps: [
          {
            id: "step-1",
            text: "check session",
            codeRefs: [
              { path: "src/auth/session.ts", line: 4 },
              { path: "src/a..b.ts", line: 1 },
              { path: "src/auth/session.ts", line: 999 },
              { path: "../etc/passwd", line: 1 },
              { path: "src/auth/session.ts", line: 7 },
            ],
          },
        ],
        removedSteps: [],
        openQuestions: [],
        changeNote: null,
      },
      ctx,
      [path.join(ctx.snapshotPath!, "src/auth/session.ts")],
    );

    const refs = verified.steps[0]!.codeRefs;
    expect(refs[0]?.verified).toBe(true);
    expect(refs[0]?.githubUrl).toBe(
      `https://github.com/acme/sample-app/blob/${sha}/src/auth/session.ts#L4`,
    );
    expect(refs[0]?.snippet).toBeTruthy();
    expect(refs[0]?.snippet?.targetLine).toBe(4);
    expect(refs[0]?.snippet?.lines.some((l) => l.includes("SessionNotFoundError"))).toBe(true);
    expect(refs[1]?.verified).toBe(true);
    expect(refs[1]?.githubUrl).toContain("src/a..b.ts#L1");
    expect(refs[2]?.verified).toBe(false);
    expect(refs[2]?.snippet).toBeUndefined();
    expect(refs[3]?.verified).toBe(false);
    expect(refs[4]?.verified).toBe(false);

    // When remoteVerified is false, verified stays true but githubUrl is omitted
    const unverifiedRemote = await verifyAndEnrichResult(
      {
        summary: "ok",
        referencedFiles: [],
        steps: [{ id: "step-1", text: "x", codeRefs: [{ path: "src/auth/session.ts", line: 1 }] }],
        removedSteps: [],
        openQuestions: [],
        changeNote: null,
      },
      { ...ctx, remoteVerified: false },
      [],
    );
    expect(unverifiedRemote.steps[0]?.codeRefs[0]?.verified).toBe(true);
    expect(unverifiedRemote.steps[0]?.codeRefs[0]?.githubUrl).toBeUndefined();
  });

  it("enforces default-deny read-only permission callback including out-of-snapshot reads (H4)", async () => {
    const snapDir = path.join(tmpRoot, "snap-guard");
    await fs.mkdir(snapDir, { recursive: true });
    await fs.writeFile(path.join(snapDir, "ok.ts"), "export {};\n");
    const outsideFile = path.join(tmpRoot, "secret.env");
    await fs.writeFile(outsideFile, "SECRET=1\n");
    const snapReal = await fs.realpath(snapDir);

    const options = [
      { optionId: "allow-1", name: "Allow", kind: "allow_once" as const },
      { optionId: "deny-1", name: "Reject", kind: "reject_once" as const },
    ];

    const allowInside = decideReadOnlyPermission(
      {
        sessionId: "s1",
        toolCall: {
          toolCallId: "t1",
          title: "Read inside",
          kind: "read",
          locations: [{ path: path.join(snapDir, "ok.ts") }],
        },
        options,
      },
      { snapshotPath: snapDir, snapshotRealPath: snapReal },
    );
    expect(allowInside.outcome).toEqual({ outcome: "selected", optionId: "allow-1" });

    // H4: read outside snapshot MUST be denied!
    const denyOutside = decideReadOnlyPermission(
      {
        sessionId: "s1",
        toolCall: {
          toolCallId: "t-out",
          title: "Read outside",
          kind: "read",
          locations: [{ path: outsideFile }],
        },
        options,
      },
      { snapshotPath: snapDir, snapshotRealPath: snapReal },
    );
    expect(denyOutside.outcome).toEqual({ outcome: "selected", optionId: "deny-1" });

    for (const dangerousKind of ["edit", "delete", "execute", "fetch", "other", undefined] as const) {
      const resp = decideReadOnlyPermission({
        sessionId: "s1",
        toolCall: { toolCallId: "t2", title: "Danger", kind: dangerousKind },
        options,
      });
      expect(resp.outcome).toEqual({ outcome: "selected", optionId: "deny-1" });
    }
  });

  it("presearches candidate files and sample matching lines from issue terms", async () => {
    const repoDir = path.join(tmpRoot, "presearch-repo");
    await createSampleGitRepo(repoDir);
    const res = await runPresearch(repoDir, makeIssue(1));
    expect(res.candidates[0]?.path).toBe("src/auth/session.ts");
    expect(res.candidates[0]?.sampleLines.length).toBeGreaterThan(0);
    expect(res.candidates[0]?.sampleLines[0]?.line).toBe(4);
    expect(res.candidates[0]?.sampleLines[0]?.text).toContain("SessionNotFoundError");
    expect(res.topLevelEntries).toContain("README.md");
    expect(res.readmeExcerpt).toContain("Sample Auth App");

    const byPath = await runPresearch(repoDir, {
      ...makeIssue(1), title: "请检查文件", body: "问题位于 `src/a..b.ts`。",
    });
    expect(byPath.candidates[0]).toMatchObject({
      path: "src/a..b.ts", matchedTerms: ["src/a..b.ts"], sampleLines: [],
    });
  });

  it("grounds CLI follow-ups in newly named files and skips README links outside the snapshot", async () => {
    const repo = path.join(tmpRoot, "repo");
    await createSampleGitRepo(repo);
    const outside = path.join(tmpRoot, "outside.txt");
    await fs.writeFile(outside, "external fixture");
    await fs.unlink(path.join(repo, "README.md"));
    await fs.symlink(outside, path.join(repo, "README.md"));
    const result = await runPresearch(repo, makeIssue(1), ["请查看 src/a..b.ts"]);
    expect(result.readmeExcerpt).toBeNull();
    expect(result.candidates).toContainEqual(expect.objectContaining({
      path: "src/a..b.ts", sampleLines: [{line: 1, text: "export const ok = true;"}],
    }));
  });

  it("detects ~/dev, ~/repos, ~/Developer, ~/Documents/GitHub and expands ~ in config paths", async () => {
    const fakeHome = path.join(tmpRoot, "fake-home");
    await fs.mkdir(path.join(fakeHome, "dev"), { recursive: true });
    await fs.mkdir(path.join(fakeHome, "repos"), { recursive: true });
    await fs.mkdir(path.join(fakeHome, "Developer"), { recursive: true });
    await fs.mkdir(path.join(fakeHome, "Documents", "GitHub"), { recursive: true });

    const detected = await detectExistingDefaultRoots(fakeHome);
    expect(detected).toContain(path.join(fakeHome, "dev"));
    expect(detected).toContain(path.join(fakeHome, "repos"));
    expect(detected).toContain(path.join(fakeHome, "Developer"));
    expect(detected).toContain(path.join(fakeHome, "Documents", "GitHub"));

    expect(expandHomePath("~/dev", fakeHome)).toBe(path.join(fakeHome, "dev"));
    expect(expandHomePath("~", fakeHome)).toBe(fakeHome);
    expect(expandHomePath("/opt/repos", fakeHome)).toBe("/opt/repos");

    // Verify loadOrCreateConfig expands `~` in persisted scanRoots and repoOverrides
    const advisorHome = process.env.ISSUE_ADVISOR_HOME!;
    await fs.mkdir(advisorHome, { recursive: true });
    await fs.writeFile(
      path.join(advisorHome, "config.json"),
      JSON.stringify({
        port: 4319,
        selectedAgentId: "devin",
        scanRoots: ["~/dev"],
        repoOverrides: { "acme/sample-app": "~/dev/sample-app" },
      }),
    );
    const loaded = await loadOrCreateConfig();
    expect(loaded.scanRoots).toEqual([path.join(os.homedir(), "dev")]);
    expect(loaded.repoOverrides["acme/sample-app"]).toBe(
      path.join(os.homedir(), "dev/sample-app"),
    );
  });
});

describe("Bridge end-to-end with Mock ACP Server", () => {
  let tmpRoot: string;
  let prevHome: string | undefined;
  let handle: BridgeServerHandle | null = null;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "issue-advisor-e2e-test-"));
    prevHome = process.env.ISSUE_ADVISOR_HOME;
    process.env.ISSUE_ADVISOR_HOME = path.join(tmpRoot, "advisor-home");
  });

  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
    if (prevHome === undefined) {
      delete process.env.ISSUE_ADVISOR_HOME;
    } else {
      process.env.ISSUE_ADVISOR_HOME = prevHome;
    }
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("preserves the command selected by older custom codex-cli configurations", async () => {
    const config = await loadOrCreateConfig();
    config.customAgents["codex-cli"] = { label: "My agent", command: "my-acp" };
    config.selectedAgentId = "codex-cli";
    const specs = getAllAgentSpecs(config);
    expect(new Set(specs.map(spec => spec.id)).size).toBe(specs.length);
    expect(specs.find(spec => spec.id === config.selectedAgentId)).toMatchObject({command:"my-acp", transport:"acp"});
    expect(specs.find(spec => spec.command === "codex")).toMatchObject({transport:"cli"});
  });

  it.each(["claude", "codex"])("analyzes through native %s without opening an ACP session", async command => {
    const agentId = command + "-cli";
    const oldPath = process.env.PATH;
    const bin = path.join(tmpRoot, "bin");
    await fs.mkdir(bin);
    const log = path.join(tmpRoot, "invocation.json");
    await fs.writeFile(path.join(bin, command), [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const args = process.argv.slice(2);",
      "if (args[0] === 'debug') { console.log(JSON.stringify({models:[{slug:'example-model',visibility:'list'},{slug:'hidden',visibility:'hide'}]})); process.exit(0); }",
      "if (args.includes('--help')) {",
      `  if (${JSON.stringify(command)} === 'codex' && args[0] !== 'exec') process.exit(2);`,
      "  console.log('--model --safe-mode --strict-mcp-config --tools --disallowedTools --disable-slash-commands --no-session-persistence --output-format --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules --strict-config --config --disable --sandbox --color');process.exit(0);",
      "}",
      "const prompt = fs.readFileSync(0, 'utf8');",
      `if (${JSON.stringify(command)} === 'codex' && !prompt) { console.error(fs.existsSync(${JSON.stringify(log + ".incompatible")}) ? 'Error: Unknown feature flag' : 'No prompt provided via stdin.'); process.exit(1); }`,
      `fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({args, prompt, cwd: process.cwd()}));`,
      "console.log(JSON.stringify({summary:'CLI result',steps:[{id:'s1',text:'check'}]}));",
    ].join("\n"), { mode: 0o700 });
    process.env.PATH = bin + path.delimiter + oldPath;
    try {
      handle = await startBridgeServer({ port: 0, token: "test", config: {
        port: 0, selectedAgentId: agentId, scanRoots: [], repoOverrides: {},
        customAgents: {}, initialTimeoutMs: 5000, followUpTimeoutMs: 5000,
      }, transportFactory: () => { throw new Error("unexpected ACP connection"); } });
      const base = `http://127.0.0.1:${handle.port}`;
      const headers = { Authorization: "Bearer test", "Content-Type": "application/json" };
      const probe = await fetch(base + "/api/agent/probe", {method: "POST", headers, body: JSON.stringify({agentId})});
      expect(probe.status).toBe(200);
      expect((await probe.json()).cliModelSuggestions).toEqual(command === "codex" ? ["example-model"] : expect.arrayContaining(["sonnet"]));
      const configure = (agentSessionOptions: Record<string, string>) => fetch(base + "/api/config", {
        method: "PUT", headers, body: JSON.stringify({selectedAgentId: agentId, agentSessionOptions}),
      });
      const model = command === "claude" ? "claude-haiku-4-5@20251001" : "example-model";
      expect((await configure({ model: " " + model + " " })).status).toBe(200);
      expect((await configure({ model: "--help" })).status).toBe(400);
      expect((await configure({ tools: "all" })).status).toBe(400);
      if (command === "codex") {
        await fs.writeFile(log + ".incompatible", "");
        const incompatible = await fetch(base + "/api/agent/probe", {method:"POST", headers,
          body:JSON.stringify({agentId, forceRefresh:true})});
        expect(incompatible.status).toBe(502);
        await fs.unlink(log + ".incompatible");
      }
      const issue = makeIssue(73);
      const response = await fetch(base + "/api/analyze", { method: "POST", headers,
        body: JSON.stringify({ issueSnapshot: issue, repoModePreference: "issue_only" }) });
      expect(response.status).toBe(200);
      expect(await parseSseEvents(response)).toContainEqual({ event: "result",
        data: expect.objectContaining({ agentId: agentId, acpSessionId: null,
          result: expect.objectContaining({summary: "CLI result"}) }) });
      const invocation = JSON.parse(await fs.readFile(log, "utf8"));
      expect(invocation.prompt).toContain(issue.title);
      const modelIndex = invocation.args.indexOf("--model");
      expect(modelIndex).toBeGreaterThanOrEqual(0);
      expect(invocation.args[modelIndex + 1]).toBe(model);
      if (command === "codex") {
        expect(invocation.args[0]).toBe("exec");
        expect(invocation.args.at(-1)).toBe("-");
        expect(invocation.args).toEqual(expect.arrayContaining(["--ephemeral", "--ignore-user-config", "--ignore-rules", 'approval_policy="never"']));
      } else {
        expect(invocation.args).toEqual(expect.arrayContaining(["--tools", "", "--strict-mcp-config", "--safe-mode"]));
      }
      expect(await fs.realpath(invocation.cwd)).toBe(await fs.realpath(path.join(process.env.ISSUE_ADVISOR_HOME!, "empty-cwd")));
      expect((await configure({})).status).toBe(200);
      const verify = vi.spyOn(verification, "verifyAndEnrichResult").mockImplementationOnce(async result => {
        await fetch(base + "/api/analyze/cancel", { method: "POST", headers, body: JSON.stringify({issueKey:issue.key}) });
        return result;
      });
      try {
        const second = await fetch(base + "/api/analyze", { method: "POST", headers,
          body: JSON.stringify({issueSnapshot: issue, repoModePreference:"issue_only"}) });
        const events = await parseSseEvents(second);
        expect(JSON.parse(await fs.readFile(log, "utf8")).args).not.toContain("--model");
        expect(events.some(item => item.event === "result")).toBe(false);
        expect(events).toContainEqual({event:"error", data:expect.objectContaining({code:"analysis_cancelled"})});
      } finally {
        verify.mockRestore();
      }
    } finally {
      process.env.PATH = oldPath;
    }
  });

  it("enforces security matrix (no Origin, Origin: null, bad Host), single-flight join, auto-repair, session reuse, and dirty snapshot detection", async () => {
    const workspaceDir = path.join(tmpRoot, "workspace");
    const repoDir = path.join(workspaceDir, "sample-app");
    await createSampleGitRepo(repoDir);

    let sessionCounter = 0;
    let promptCounter = 0;
    let shouldDirtySnapshotOnNextPrompt = false;
    let malformedOutput = false;
    let lastCwd = "";
    const permissionDecisions: string[] = [];

    const mockAgent = agent({ name: "mock-acp-agent" })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {},
        agentInfo: { name: "MockAgent", version: "1.0.0" },
      }))
      .onRequest(methods.agent.session.new, ({ params }) => {
        sessionCounter++;
        lastCwd = params.cwd;
        return {
          sessionId: `mock-sess-${sessionCounter}`,
          configOptions: [
            {
              id: "mode",
              name: "Mode",
              category: "mode",
              type: "select",
              currentValue: "build",
              options: [
                { value: "build", name: "Build" },
                { value: "plan", name: "Plan" },
              ],
            },
          ],
        };
      })
      .onRequest(methods.agent.session.setConfigOption, ({ params }) => ({
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: String(params.value),
            options: [
              { value: "build", name: "Build" },
              { value: "plan", name: "Plan" },
            ],
          },
        ],
      }))
      .onRequest(methods.agent.session.prompt, async ({ params, client: clientCtx }) => {
        promptCounter++;
        // Small delay on prompt 1 so concurrent subscriber joins cleanly
        if (promptCounter === 1) {
          await new Promise((r) => setTimeout(r, 80));
          const execPerm = await clientCtx.request(methods.client.session.requestPermission, {
            sessionId: params.sessionId,
            toolCall: { toolCallId: "tc-exec", title: "Run shell", kind: "execute" },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          });
          permissionDecisions.push(
            execPerm.outcome.outcome === "selected" ? execPerm.outcome.optionId : "cancelled",
          );

          await clientCtx.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-read-1",
              title: "Read src/auth/session.ts",
              kind: "read",
              locations: [{ path: path.join(lastCwd, "src/auth/session.ts"), line: 1 }],
            },
          });

          await clientCtx.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Sorry, not valid JSON yet" },
            },
          });
          return { stopReason: "end_turn" };
        }

        if (promptCounter === 2) {
          const v1Json = JSON.stringify({
            summary: "getSession 在内存 Map 未命中时直接抛 SessionNotFoundError。",
            referencedFiles: [{ path: "src/auth/session.ts", note: "内存 Session Map" }],
            steps: [
              { id: "step-1", text: "检查单机重启导致的内存丢失", codeRefs: [{ path: "src/auth/session.ts", line: 1 }] },
              { id: "step-2", text: "检查 getSession 未命中时的异常处理", codeRefs: [{ path: "src/auth/session.ts", line: 4 }] },
            ],
            removedSteps: [],
            openQuestions: [
              { id: "q-1", question: "是否运行在多副本集群？", whyItMatters: "多副本下内存 Map 无法跨实例共享", status: "open", resolvedBy: null },
            ],
            changeNote: null,
          });
          await clientCtx.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "```json\n" + v1Json + "\n```" },
            },
          });
          return { stopReason: "end_turn" };
        }

        if (shouldDirtySnapshotOnNextPrompt) {
          await fs.writeFile(path.join(lastCwd, "sneaky-edit.txt"), "dirty!");
        }
        const v2Json = JSON.stringify({
          summary: "已确认为 k8s 多副本导致内存 Map Session 无法跨 Pod 共享。",
          referencedFiles: [{ path: "src/auth/session.ts", note: "需改造成 Redis" }],
          steps: [
            { id: "step-2", text: "微调文案", codeRefs: [{ path: "src/auth/session.ts", line: 4 }], change: "unchanged", reason: null },
            { id: "step-99", text: "将内存 Map 替换为 Redis 共享 Session 存储", codeRefs: [{ path: "src/auth/session.ts", line: 1 }], change: "added", reason: "k8s 多副本" },
          ],
          removedSteps: [],
          openQuestions: [
            { id: "q-1", question: "是否运行在多副本集群？", whyItMatters: "多副本下内存 Map 无法跨实例共享", status: "resolved", resolvedBy: "仅在 k8s 多副本出现" },
          ],
          changeNote: "移除单机排查，新增 Redis 共享 Session 改造步骤。",
        });
        await clientCtx.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: malformedOutput ? "invalid" : v2Json } },
        });
        return { stopReason: "end_turn" };
      });

    const token = "a".repeat(64);
    handle = await startBridgeServer({
      port: 0,
      token,
      config: {
        port: 0,
        selectedAgentId: "opencode",
        scanRoots: [workspaceDir],
        repoOverrides: {},
        customAgents: {},
        initialTimeoutMs: 15_000,
        followUpTimeoutMs: 15_000,
      },
      transportFactory: () => ({ target: mockAgent }),
    });

    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const validHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      Origin: `chrome-extension://${FIXED_EXTENSION_ID}`,
    };

    // Security matrix (Test #10)
    // 1. No Origin + valid token -> 200
    const noOriginResp = await fetch(`${baseUrl}/api/health`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(noOriginResp.status).toBe(200);

    // 2. Origin: null -> 403
    const nullOriginResp = await fetch(`${baseUrl}/api/health`, {
      headers: { Authorization: `Bearer ${token}`, Origin: "null" },
    });
    expect(nullOriginResp.status).toBe(403);

    // 3. Host: localhost:<port> -> 403
    const localhostStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: handle!.port,
          path: "/api/health",
          method: "GET",
          headers: {
            Host: `localhost:${handle!.port}`,
            Authorization: `Bearer ${token}`,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(localhostStatus).toBe(403);

    // 4. B1 + H2: Concurrent duplicate /api/analyze on the same issue attaches to ONE single run!
    const issueSnapshot = makeIssue(42);
    const [r1a, r1b] = await Promise.all([
      fetch(`${baseUrl}/api/analyze`, {
        method: "POST",
        headers: validHeaders,
        body: JSON.stringify({ issueSnapshot }),
      }),
      new Promise<Response>((resolve) =>
        setTimeout(() => {
          resolve(
            fetch(`${baseUrl}/api/analyze`, {
              method: "POST",
              headers: validHeaders,
              body: JSON.stringify({ issueSnapshot }),
            }),
          );
        }, 25),
      ),
    ]);

    const [events1a, events1b] = await Promise.all([parseSseEvents(r1a), parseSseEvents(r1b)]);
    const res1a = events1a.find((e) => e.event === "result")?.data as { runId: string; result: unknown; acpSessionId: string };
    const res1b = events1b.find((e) => e.event === "result")?.data as { runId: string; result: unknown; acpSessionId: string };
    expect(res1a).toBeTruthy();
    expect(res1b).toBeTruthy();
    // Both subscribers received the exact same runId and only 1 session was created!
    expect(res1a.runId).toBe(res1b.runId);
    expect(sessionCounter).toBe(1);
    expect(permissionDecisions).toEqual(["deny"]);

    const logsUrl = baseUrl + "/api/logs/recent";
    expect((await fetch(logsUrl)).status).toBe(401);
    expect((await fetch(logsUrl, { headers: { ...validHeaders, Origin: "null" } })).status).toBe(403);
    const recent = async (id: string, limit = 50): Promise<BridgeLogEntry[]> => {
      const response = await fetch(logsUrl + "?runId=" + id + "&limit=" + limit, { headers: validHeaders });
      expect(response.status).toBe(200);
      const { entries, logPath } = await response.json();
      expect(logPath).toBe(path.join(process.env.ISSUE_ADVISOR_HOME!, "logs/bridge.jsonl"));
      expect(entries.every((entry: BridgeLogEntry) => entry.runId === id)).toBe(true);
      return entries;
    };
    const trace = await recent(res1a.runId);
    expect(trace.map(entry => entry.event)).toEqual(expect.arrayContaining([
      "run.start", "run.attach", "acp.repair", "acp.session", "run.complete",
    ]));
    expect(trace.filter(entry => entry.event === "run.stage").map(entry => entry.stage)).toEqual([
      "resolving_repo", "preparing_snapshot", "presearching", "analyzing", "verifying",
    ]);
    expect(trace.filter(entry => entry.event === "run.stage").every(entry => entry.durationMs! >= 0)).toBe(true);
    expect(await recent(res1a.runId, 0)).toHaveLength(1);
    expect(JSON.stringify(trace)).not.toContain(issueSnapshot.body);

    // Verify /api/runs/latest carries issueSnapshot for cold-panel recovery (B1)
    const latestResp = await fetch(
      `${baseUrl}/api/runs/latest?issueKey=${encodeURIComponent(issueSnapshot.key)}`,
      { headers: validHeaders },
    );
    const latestData = (await latestResp.json()) as {
      found: boolean;
      status: string;
      result: { runId: string; issueSnapshot: IssueSnapshot };
    };
    expect(latestData.found).toBe(true);
    expect(latestData.result.runId).toBe(res1a.runId);
    expect(latestData.result.issueSnapshot.title).toBe(issueSnapshot.title);

    // Follow-up reuses session & detects dirty snapshot
    shouldDirtySnapshotOnNextPrompt = true;
    const r2 = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST",
      headers: validHeaders,
      body: JSON.stringify({
        issueSnapshot,
        supplement: "仅在 k8s 多副本出现",
        previousSupplements: [],
        previousResult: res1a.result,
      }),
    });
    const events2 = await parseSseEvents(r2);
    const res2 = events2.find((e) => e.event === "result")?.data as {
      result: {
        steps: Array<{ id: string; text: string; change?: string }>;
        removedSteps: Array<{ id: string }>;
        untrustedWarning?: string | null;
      };
    };
    expect(sessionCounter).toBe(1);
    expect(res2.result.steps.find((s) => s.id === "step-2")?.text).toBe(
      "检查 getSession 未命中时的异常处理",
    );
    expect(res2.result.removedSteps[0]?.id).toBe("step-1");
    expect(res2.result.untrustedWarning).toContain("未预期改动");

    malformedOutput = true;
    const previousCount = promptCounter;
    const dirtyMalformed = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST", headers: validHeaders, body: JSON.stringify({ issueSnapshot }),
    });
    const dirtyEvents = await parseSseEvents(dirtyMalformed);
    expect(dirtyEvents).toContainEqual({
      event: "error", data: expect.objectContaining({ code: "snapshot_dirty" }),
    });
    const { runId: failedRunId } = dirtyEvents.find(e => e.event === "error")!.data as { runId: string };
    expect(failedRunId).toBeTruthy();
    expect(await recent(failedRunId)).toContainEqual(expect.objectContaining({ event: "run.error", errorCode: "snapshot_dirty" }));
    expect(promptCounter).toBe(previousCount + 1);
    await expect(fs.stat(lastCwd)).rejects.toThrow();

  });

  it("forces timeout when agent ignores cancel and recovers for the next run (H1)", async () => {
    const workspaceDir = path.join(tmpRoot, "workspace-h1");
    const repoDir = path.join(workspaceDir, "sample-app");
    await createSampleGitRepo(repoDir);

    let callNum = 0;
    const makeMockAgent = () =>
      agent({ name: "hanging-agent" })
        .onRequest(methods.agent.initialize, () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: {},
        }))
        .onRequest(methods.agent.session.new, () => ({
          sessionId: `s-${++callNum}`,
          configOptions: [
            {
              id: "mode",
              name: "Mode",
              category: "mode",
              type: "select",
              currentValue: "plan",
              options: [{ value: "plan", name: "Plan" }],
            },
          ],
        }))
        .onRequest(methods.agent.session.prompt, async ({ params, client: clientCtx }) => {
          if (callNum === 1) {
            // Hang forever ignoring cancel!
            await new Promise(() => {});
          }
          await clientCtx.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: JSON.stringify({
                  summary: "recovered after timeout",
                  referencedFiles: [],
                  steps: [{ id: "step-1", text: "ok", codeRefs: [] }],
                  removedSteps: [],
                  openQuestions: [],
                  changeNote: null,
                }),
              },
            },
          });
          return { stopReason: "end_turn" };
        });

    const token = "c".repeat(64);
    handle = await startBridgeServer({
      port: 0,
      token,
      cancelGraceMs: 80,
      config: {
        port: 0,
        selectedAgentId: "opencode",
        scanRoots: [workspaceDir],
        repoOverrides: {},
        customAgents: {},
        initialTimeoutMs: 120,
        followUpTimeoutMs: 5000,
      },
      transportFactory: () => ({ target: makeMockAgent() }),
    });

    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      Origin: `chrome-extension://${FIXED_EXTENSION_ID}`,
    };

    // First call times out despite agent ignoring cancel
    const r1 = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST",
      headers,
      body: JSON.stringify({ issueSnapshot: makeIssue(101) }),
    });
    const ev1 = await parseSseEvents(r1);
    const err1 = ev1.find((e) => e.event === "error")?.data as { code: string };
    expect(err1?.code).toBe("analysis_timeout");

    // Next run succeeds cleanly (busy was cleared & hung process disposed)
    const r2 = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST",
      headers,
      body: JSON.stringify({ issueSnapshot: makeIssue(101) }),
    });
    const ev2 = await parseSseEvents(r2);
    const res2 = ev2.find((e) => e.event === "result")?.data as { result: { summary: string } };
    expect(res2?.result.summary).toBe("recovered after timeout");
  });

  it("does not abort /api/repo/clone after reading request body, and aborts only on real socket close (M1)", async () => {
    let cloneAborted = false;
    let cloneCompleted = false;

    const token = "d".repeat(64);
    handle = await startBridgeServer({
      port: 0,
      token,
      config: {
        port: 0,
        selectedAgentId: "opencode",
        scanRoots: [],
        repoOverrides: {},
        customAgents: {},
        initialTimeoutMs: 5000,
        followUpTimeoutMs: 5000,
      },
      cloneFn: async ({ signal, onProgress }) => {
        onProgress?.("cloning 50%");
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(() => {
            cloneCompleted = true;
            resolve();
          }, 120);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            cloneAborted = true;
            reject(new Error("Clone cancelled"));
          });
        });
        return { cachedPath: "/tmp/fake", branch: "main" };
      },
    });

    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const resp = await fetch(`${baseUrl}/api/repo/clone`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        Origin: `chrome-extension://${FIXED_EXTENSION_ID}`,
      },
      body: JSON.stringify({ owner: "acme", repo: "sample-app" }),
    });
    const events = await parseSseEvents(resp);
    expect(cloneAborted).toBe(false);
    expect(cloneCompleted).toBe(true);
    expect(events.some((e) => e.event === "done")).toBe(true);
  });

  it("normalizes tool_activity relative paths, ignores root dir & empty updates, falls back to allAssistantText, and preserves supplement on result SSE", async () => {
    const workspaceDir = path.join(tmpRoot, "workspace-telemetry");
    const repoDir = path.join(workspaceDir, "sample-app");
    await createSampleGitRepo(repoDir);

    let lastCwd = "";
    let promptCount = 0;

    let announceRead!: () => void;
    let resumePrompt!: () => void;
    const read = new Promise<void>(resolve => { announceRead = resolve; });
    const resume = new Promise<void>(resolve => { resumePrompt = resolve; });
    const telemetryAgent = agent({ name: "telemetry-agent" })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {},
      }))
      .onRequest(methods.agent.session.new, ({ params }) => {
        lastCwd = params.cwd;
        return {
          sessionId: "sess-telemetry",
          configOptions: [
            {
              id: "mode",
              name: "Mode",
              category: "mode",
              type: "select",
              currentValue: "ask",
              options: [{ value: "ask", name: "Ask" }],
            },
          ],
        };
      })
      .onRequest(methods.agent.session.prompt, async ({ params, client: clientCtx }) => {
        promptCount++;
        // 1. Search pointing to snapshot root directory itself (must NOT increment filesReadCount)
        await clientCtx.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-search",
            title: "Search for SessionNotFoundError",
            kind: "search",
            locations: [{ path: lastCwd }],
          },
        });
        // 2. Read real file inside snapshot
        await clientCtx.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-read",
            title: "Read file",
            kind: "read",
            locations: [{ path: path.join(lastCwd, "src/auth/session.ts"), line: 1 }],
          },
        });
        // 3. Bare tool_call_update without title or locations (must be suppressed, not emit "查阅代码")
        await clientCtx.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-read",
            status: "completed",
          },
        });
        // 4. Emit valid JSON, then a stray tool_call + closing prose so textAfterLastTool fails JSON parse
        //    but allAssistantText still holds the valid JSON (must succeed without repair turn!)
        const payload = JSON.stringify({
          summary: promptCount === 1 ? "首轮分析摘要" : "补充后分析摘要",
          referencedFiles: [{ path: "src/auth/session.ts", note: "session store" }],
          steps: [
            {
              id: "step-1",
              text: promptCount === 1 ? "检查 getSession" : "改用 Redis 存储 Session",
              codeRefs: [{ path: "src/auth/session.ts", line: 4 }],
              ...(promptCount > 1 ? { change: "modified", reason: "多副本部署" } : {}),
            },
          ],
          removedSteps: [],
          openQuestions: [],
          changeNote: promptCount > 1 ? "切换至多副本方案" : null,
        });
        await clientCtx.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "```json\n" + payload + "\n```" },
          },
        });
        await clientCtx.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-final-think",
            title: "Finalize",
            kind: "think",
          },
        });
        if (promptCount === 1) {
          announceRead();
          await resume;
        }
        await clientCtx.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "以上为最终建议。" },
          },
        });
        return { stopReason: "end_turn" };
      });

    const token = "e".repeat(64);
    handle = await startBridgeServer({
      port: 0,
      token,
      config: {
        port: 0,
        selectedAgentId: "devin",
        scanRoots: [workspaceDir],
        repoOverrides: {},
        customAgents: {},
        initialTimeoutMs: 10_000,
        followUpTimeoutMs: 10_000,
      },
      transportFactory: () => ({ target: telemetryAgent }),
    });

    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      Origin: `chrome-extension://${FIXED_EXTENSION_ID}`,
    };

    const issueSnapshot = makeIssue(77);
    const r1 = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST",
      headers,
      body: JSON.stringify({ issueSnapshot }),
    });
    await read;
    const [reattached, joined] = await Promise.all([
      fetch(baseUrl + "/api/runs/stream?issueKey=" + encodeURIComponent(issueSnapshot.key), {headers}),
      fetch(baseUrl + "/api/analyze", {method: "POST", headers, body: JSON.stringify({issueSnapshot})}),
    ]).finally(resumePrompt);
    const [ev1, ...replays] = await Promise.all([parseSseEvents(r1), parseSseEvents(reattached), parseSseEvents(joined)]);
    const start = ev1.find(e => e.event === "run_started")?.data;
    expect(start).toMatchObject({startedAt: expect.any(Number)});
    for (const replay of replays) {
      expect(replay[0]?.data).toEqual(start);
      expect(replay.map(e => e.data)).toContainEqual(expect.objectContaining({
        type: "tool_activity", filePath: "src/auth/session.ts", filesReadCount: 1,
      }));
    }

    // Must not have triggered repair turn (promptCount === 1)
    expect(promptCount).toBe(1);

    const activities = ev1
      .filter((e) => e.event === "tool_activity")
      .map((e) => e.data as { title: string; filePath?: string; filesReadCount: number });
    // Bare tool_call_update ("查阅代码") must NOT appear
    expect(activities.some((a) => a.title === "查阅代码")).toBe(false);
    // Read file activity must have normalized relative path and filesReadCount === 1 (root dir ignored)
    const readAct = activities.find((a) => a.filePath === "src/auth/session.ts");
    expect(readAct).toBeTruthy();
    expect(readAct?.filesReadCount).toBe(1);
    expect(activities.every((a) => !a.filePath || !path.isAbsolute(a.filePath))).toBe(true);

    const res1 = ev1.find((e) => e.event === "result")?.data as {
      supplement?: string | null;
      result: unknown;
    };
    expect(res1.supplement).toBeNull();

    // Follow-up run must echo supplement on the `result` SSE event
    const r2 = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        issueSnapshot,
        supplement: "仅多副本复现",
        previousSupplements: [],
        previousResult: res1.result,
      }),
    });
    const ev2 = await parseSseEvents(r2);
    const res2 = ev2.find((e) => e.event === "result")?.data as { supplement?: string | null };
    expect(res2.supplement).toBe("仅多副本复现");
  });

  it("returns actionable hint when ACP agent fails with quota/usage limit error", async () => {
    const workspaceDir = path.join(tmpRoot, "workspace-quota");
    const repoDir = path.join(workspaceDir, "sample-app");
    await createSampleGitRepo(repoDir);

    const issue = { ...makeIssue(606), body: 'private body with "quotes"\nand a second line' };
    const quotaAgent = agent({ name: "quota-agent" })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {},
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: "sess-quota",
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "plan",
            options: [{ value: "plan", name: "Plan" }],
          },
        ],
      }))
      .onRequest(methods.agent.session.prompt, () => {
        throw new Error(
          `Free usage limit reached. ${JSON.stringify({ body: issue.body })} Bearer sensitive-provider-token`,
        );
      });

    const token = "f".repeat(64);
    handle = await startBridgeServer({
      port: 0,
      token,
      config: {
        port: 0,
        selectedAgentId: "opencode",
        scanRoots: [workspaceDir],
        repoOverrides: {},
        customAgents: {},
        initialTimeoutMs: 10_000,
        followUpTimeoutMs: 10_000,
      },
      transportFactory: () => ({ target: quotaAgent }),
    });

    const resp = await fetch(`http://127.0.0.1:${handle.port}/api/analyze`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        Origin: `chrome-extension://${FIXED_EXTENSION_ID}`,
      },
      body: JSON.stringify({ issueSnapshot: issue }),
    });
    const events = await parseSseEvents(resp);
    const errEv = events.find((e) => e.event === "error")?.data as {
      code: string;
      message: string;
      hint?: string;
    };
    const logs = await (await fetch(`http://127.0.0.1:${handle.port}/api/logs/recent`, {
      headers: { Authorization: `Bearer ${token}` },
    })).text();
    expect(errEv.message).not.toMatch(/private body|second line|sensitive-provider-token/);
    expect(logs).not.toMatch(/private body|second line|sensitive-provider-token/);
    expect(errEv?.code).toBe("agent_auth_required");
    expect(errEv?.hint).toContain("切换");
  });

  it("probes non-mode ACP session options, rejects HTTP mode override, and applies safe speed/model overrides", async () => {
    const workspaceDir = path.join(tmpRoot, "workspace-options");
    const repoDir = path.join(workspaceDir, "sample-app");
    await createSampleGitRepo(repoDir);

    const setCalls: Array<{ configId: string; value: string }> = [];

    let offerReadOnly = true;
    let invalidateDuringSetup = false;
    let promptCount = 0;
    const optionsAgent = agent({ name: "options-agent" })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {},
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: `sess-opt-${setCalls.length}`,
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "accept-edits",
            options: [
              { value: "accept-edits", name: "Code" },
              ...(offerReadOnly ? [{ value: "ask", name: "Ask" }] : []),
            ],
          },
          {
            id: "speed",
            name: "Speed",
            category: "model_config",
            type: "select",
            currentValue: "standard",
            options: [
              { value: "standard", name: "Standard" },
              { value: "ultrafast", name: "Ultrafast" },
            ],
          },
        ],
      }))
      .onRequest(methods.agent.session.setConfigOption, async ({ params, client: clientCtx }) => {
        if (invalidateDuringSetup && params.configId === "speed") {
          await clientCtx.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: "current_mode_update", currentModeId: "accept-edits" },
          });
        }
        setCalls.push({ configId: params.configId, value: String(params.value) });
        return {
          configOptions: [
            {
              id: "mode",
              name: "Mode",
              category: "mode",
              type: "select",
              currentValue: params.configId === "mode" ? String(params.value) : "ask",
              options: [
                { value: "accept-edits", name: "Code" },
                { value: "ask", name: "Ask" },
              ],
            },
            {
              id: "speed",
              name: "Speed",
              category: "model_config",
              type: "select",
              currentValue: params.configId === "speed" ? String(params.value) : "standard",
              options: [
                { value: "standard", name: "Standard" },
                { value: "ultrafast", name: "Ultrafast" },
              ],
            },
          ],
        };
      })
      .onRequest(methods.agent.session.prompt, async ({ params, client: clientCtx }) => {
        promptCount++;
        await clientCtx.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: JSON.stringify({
                summary: "ok",
                referencedFiles: [],
                steps: [{ id: "step-1", text: "check", codeRefs: [{ path: "src/auth/session.ts", line: 4 }] }],
                removedSteps: [],
                openQuestions: [],
                changeNote: null,
              }),
            },
          },
        });
        return { stopReason: "end_turn" };
      });

    const token = "g".repeat(64);
    handle = await startBridgeServer({
      port: 0,
      token,
      config: {
        port: 0,
        selectedAgentId: "devin",
        scanRoots: [workspaceDir],
        repoOverrides: {},
        customAgents: {},
        initialTimeoutMs: 10_000,
        followUpTimeoutMs: 10_000,
      },
      transportFactory: () => ({ target: optionsAgent }),
    });

    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      Origin: `chrome-extension://${FIXED_EXTENSION_ID}`,
    };

    // 1. Probe returns `speed` and NEVER exposes `mode`
    const probeResp = await fetch(`${baseUrl}/api/agent/probe`, {
      method: "POST",
      headers,
      body: JSON.stringify({ agentId: "devin" }),
    });
    expect(probeResp.status).toBe(200);
    const probeData = (await probeResp.json()) as {
      agentId: string;
      options: Array<{ id: string }>;
      readOnlyModes: string[];
    };
    expect(probeData.options.map((o) => o.id)).toEqual(["speed"]);
    expect(probeData.readOnlyModes).toEqual(["ask"]);

    // 2. Attempting to override `mode` over HTTP MUST be rejected with 400!
    const badPut = await fetch(`${baseUrl}/api/config`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        selectedAgentId: "devin",
        agentSessionOptions: { mode: "accept-edits" },
      }),
    });
    expect(badPut.status).toBe(400);

    // 3. Safe non-mode option `speed: ultrafast` is accepted and applied during analysis
    const goodPut = await fetch(`${baseUrl}/api/config`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        selectedAgentId: "devin",
        agentSessionOptions: { speed: "ultrafast" },
      }),
    });
    expect(goodPut.status).toBe(200);

    const analyzeResp = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST",
      headers,
      body: JSON.stringify({ issueSnapshot: makeIssue(91) }),
    });
    const events = await parseSseEvents(analyzeResp);
    expect(events.some((e) => e.event === "result")).toBe(true);
    expect(setCalls).toContainEqual({ configId: "mode", value: "ask" });
    expect(setCalls).toContainEqual({ configId: "speed", value: "ultrafast" });
    invalidateDuringSetup = true;
    const blocked = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST", headers, body: JSON.stringify({ issueSnapshot: makeIssue(92) }),
    });
    expect(await parseSseEvents(blocked)).toContainEqual({
      event: "error", data: expect.objectContaining({ code: "readonly_unverified" }),
    });
    offerReadOnly = false;
    invalidateDuringSetup = false;
    const unsupported = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST", headers,
      body: JSON.stringify({ issueSnapshot: makeIssue(93), allowUnverifiedReadOnly: true }),
    });
    expect(await parseSseEvents(unsupported)).toContainEqual({
      event: "error", data: expect.objectContaining({ code: "readonly_unverified" }),
    });
    expect(promptCount).toBe(1);
  });
});
