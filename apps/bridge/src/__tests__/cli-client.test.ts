import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { runCliAnalysis } from "../cli-client.js";
import { getBuiltinAgentSpecs } from "../config.js";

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
