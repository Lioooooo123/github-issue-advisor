import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BridgeLogEntrySchema } from "@issue-advisor/shared";
import { getLogPath, getLogsDir } from "../config.js";
import { BridgeLogger } from "../logger.js";

let home: string;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "ia-logs-"));
  vi.stubEnv("ISSUE_ADVISOR_HOME", home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

it("redacts and bounds entries before buffering, printing and rotating private JSONL files", async () => {
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const logger = new BridgeLogger({ maxBytes: 50, consoleOutput: true });
    for (let i = 0; i < 4; i++) {
      logger.log("cli.turn", {
        runId: String(i), message: "Bearer secret\n" + "x".repeat(500),
        meta: { diagnostic: '{"Authorization":"Basic private-header"}', stderrTail: "Bearer other-secret", nativeToken: "private-token", promptText: "private-prompt" },
      });
    }
    await logger.flush();
    expect(await fs.readdir(getLogsDir())).toEqual(["bridge.jsonl", "bridge.jsonl.1", "bridge.jsonl.2"]);
    expect((await fs.stat(getLogsDir())).mode & 0o777).toBe(0o700);
    for (const [i, suffix] of ["", ".1", ".2"].entries()) {
      const file = getLogPath() + suffix;
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      const line = await fs.readFile(file, "utf8");
      expect(line.trim().split("\n")).toHaveLength(1);
      expect(line).not.toMatch(/secret|private-header|private-token|private-prompt/);
      const entry = BridgeLogEntrySchema.parse(JSON.parse(line));
      expect(entry.runId).toBe(String(3 - i));
      expect(entry.message?.length).toBeLessThanOrEqual(400);
      expect(entry.meta?.stderrTail).toBe("Bearer [REDACTED]");
      expect(logger.getRecent({ runId: entry.runId })).toEqual([entry]);
    }
    expect(JSON.stringify(print.mock.calls)).not.toMatch(/secret|private-header|private-token|private-prompt/);
  } finally {
    print.mockRestore();
  }
});

it("retains the newest 200 entries even when disk writes fail", async () => {
  await fs.writeFile(getLogsDir(), "not a directory");
  const logger = new BridgeLogger();
  for (let i = 0; i < 201; i++) logger.log("run.stage", { runId: String(i) });
  await logger.flush();
  expect(logger.getRecent({ limit: 200 })).toHaveLength(200);
  expect(logger.getRecent({ runId: "0" })).toEqual([]);
});
