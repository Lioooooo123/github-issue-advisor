import { ChildProcess, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { runCliAnalysis } from "../cli-client.js";
import { getBuiltinAgentSpecs } from "../config.js";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {...actual, spawn: vi.fn(actual.spawn)};
});

const preset = getBuiltinAgentSpecs().find(agent => agent.id === "claude-cli")!;

let tmpRoot: string;
beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), "ia-cli-"));
  vi.stubEnv("ISSUE_ADVISOR_HOME", tmpRoot);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(tmpRoot, { recursive: true, force: true });
});

it.each([
  { script: "process.stdout.write('invalid')", code: "json_repair_failed" },
  { script: "process.stderr.write('Failed to authenticate: login expired'); process.exit(1)", code: "agent_auth_required" },
  { script: "setInterval(() => {}, 1000)", code: "analysis_timeout" },
  { script: "process.stdout.write('invalid')", code: "snapshot_dirty" },
  { script: "setInterval(() => {}, 1000)", code: "analysis_cancelled" },
])("checks the snapshot after $code", async ({ script, code }) => {
  const controller = new AbortController();
  const checkSnapshotAfterPrompt = vi.fn(async () => code === "snapshot_dirty" ? "dirty" : null);
  const running = runCliAnalysis({
    spec: { ...preset, command: process.execPath, args: ["-e", script] },
    issueKey: "sample/demo#1", snapshotPath: "", promptText: "test",
    timeoutMs: code === "analysis_timeout" ? 100 : 5000, signal: controller.signal,
    checkSnapshotAfterPrompt,
    callbacks: { onPhaseChange: () => {
      if (code === "analysis_cancelled") setTimeout(() => controller.abort(), 30);
    } },
  });
  await expect(running).rejects.toMatchObject({ code });
  expect(checkSnapshotAfterPrompt).toHaveBeenCalledOnce();
});

it("gives the Codex login command when its provider rejects authentication", async () => {
  const codex = getBuiltinAgentSpecs().find(agent => agent.id === "codex-cli")!;
  await expect(runCliAnalysis({
    spec: { ...codex, command: process.execPath, args: ["-e", "console.error('401 Unauthorized'); process.exit(1)"] },
    issueKey: "sample/demo#1", snapshotPath: "", promptText: "test", timeoutMs: 5000,
    checkSnapshotAfterPrompt: async () => null,
  })).rejects.toMatchObject({code: "agent_auth_required", hint: expect.stringContaining("codex login")});
});

it.skipIf(process.platform === "win32")("cancels the native process behind a CLI launcher", async () => {
  const pidFile = path.join(tmpRoot, "child.pid");
  const launcher = [
    "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], {stdio:'inherit'});",
    "require('node:fs').writeFileSync(process.argv[1], String(child.pid));",
  ].join("\n");
  const controller = new AbortController();
  const result = runCliAnalysis({
    spec: { ...preset, command: process.execPath, args: ["-e", launcher, pidFile] },
    issueKey: "sample/demo#1", snapshotPath: "", promptText: "test", timeoutMs: 10000, signal: controller.signal,
    checkSnapshotAfterPrompt: async () => null,
  });
  try {
    const pid = await vi.waitFor(async () => Number(await readFile(pidFile, "utf8")));
    controller.abort();
    await expect(result).rejects.toMatchObject({code: "analysis_cancelled"});
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
  } finally {
    controller.abort();
    await result.catch(() => {});
  }
});

it("points users back to model settings when the CLI rejects their chosen model", async () => {
  await expect(runCliAnalysis({
    spec: { ...preset, command: process.execPath, args: ["-e", "console.error('model_not_found'); process.exit(1)", "--"] },
    issueKey: "sample/demo#1", snapshotPath: "", promptText: "test", timeoutMs: 5000,
    sessionOptions: { model: "unavailable" }, checkSnapshotAfterPrompt: async () => null,
  })).rejects.toMatchObject({code: "agent_model_unavailable", message: expect.stringContaining("unavailable")});
});

it("reports a missing executable even when spawn never emits close", async () => {
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  vi.mocked(spawn).mockImplementationOnce(() => {
    process.nextTick(() => child.emit("error", Object.assign(new Error("missing"), {code: "ENOENT"})));
    return child;
  });
  await expect(runCliAnalysis({spec: {...preset, command: path.join(tmpRoot, "absent")},
    issueKey: "a/b#1", snapshotPath: "", promptText: "first", timeoutMs: 60_000,
    checkSnapshotAfterPrompt: async () => null})).rejects.toMatchObject({code: "agent_not_found"});
}, 1500);

it("repairs invalid JSON once with prior output and preserves the original environment", async () => {
  const script = "const input=require('fs').readFileSync(0,'utf8');console.log(input.includes('broken-output') && process.env.REPAIR_TEST && process.env.PATH ? JSON.stringify({summary:'fixed',steps:[{id:'s',text:'ok'}]}) : 'broken-output')";
  const check = vi.fn(async () => null);
  const repairing = vi.fn();
  const diagnostic = vi.fn();
  const output = await runCliAnalysis({spec: {...preset, command: process.execPath, args: ["-e", script], env: {REPAIR_TEST: "1"}},
    issueKey: "a/b#1", snapshotPath: "", promptText: "first", timeoutMs: 5000,
    checkSnapshotAfterPrompt: check, callbacks: {onRepairing: repairing, onDiagnostic: diagnostic}});
  expect(output.result.summary).toBe("fixed");
  expect(check).toHaveBeenCalledOnce();
  expect(repairing).toHaveBeenCalledOnce();
  expect(diagnostic.mock.calls.map(([event, data]) => [event, data.meta])).toEqual([
    ["cli.turn", { exitCode: 0, repair: false }], ["cli.turn", { exitCode: 0, repair: true }],
  ]);
});

it("keeps stderr failure context without printing prompt echoes or model output", async () => {
  const diagnostic = vi.fn();
  const script = [
    "const input = require('fs').readFileSync(0, 'utf8');",
    "console.error(JSON.stringify({input}));",
    "console.error('Bearer secret-value: provider failure');",
    "console.log('private model output'); process.exit(1);",
  ].join("\n");
  await expect(runCliAnalysis({
    spec: { ...preset, command: process.execPath, args: ["-e", script] },
    issueKey: "a/b#1", snapshotPath: "", promptText: 'private "quoted"\nissue text', timeoutMs: 5000,
    checkSnapshotAfterPrompt: async () => null, callbacks: { onDiagnostic: diagnostic },
  })).rejects.toMatchObject({ code: "internal_error" });
  expect(diagnostic).toHaveBeenCalledWith("cli.turn", expect.objectContaining({
    durationMs: expect.any(Number), meta: { exitCode: 1, repair: false, stderrTail: expect.stringContaining("provider failure") },
  }));
  expect(JSON.stringify(diagnostic.mock.calls)).not.toMatch(/private|quoted|issue text|secret-value/);
});
