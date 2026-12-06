import fs from "node:fs/promises";
import path from "node:path";
import type { BridgeLogEntry } from "@issue-advisor/shared";
import { getLogPath } from "./config.js";

type LogFields = Partial<Omit<BridgeLogEntry, "ts" | "event">>;

export function sanitizeLogText(text: string, sensitive: readonly string[] = []): string {
  let clean = text;
  for (const value of sensitive) {
    if (!value || value.length > clean.length) continue;
    clean = clean.replaceAll(value, "[REDACTED]");
    // Provider errors can embed the request in a serialized JSON object.
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) clean = clean.replaceAll(escaped, "[REDACTED]");
  }
  return clean.replace(/Authorization[\\"'\s]*:[^\r\n]*/gi, "[REDACTED]")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]").replace(/[\x00-\x1f\x7f]/g, " ");
}

export class BridgeLogger {
  private readonly entries: BridgeLogEntry[] = [];
  private pending = Promise.resolve();
  private readonly file = getLogPath();
  private secrets: string[] = [];

  constructor(private readonly options: { maxBytes?: number; consoleOutput?: boolean } = {}) {}

  redactSecrets(...values: (string | undefined)[]): void {
    this.secrets = values.filter((value): value is string => Boolean(value));
  }

  log(event: string, fields: LogFields = {}): void {
    const clean = (value: string) => sanitizeLogText(value, this.secrets).slice(0, 400);
    const entry: BridgeLogEntry = {
      ts: new Date().toISOString(), level: fields.level ?? "info", event: clean(event),
      durationMs: fields.durationMs, statusCode: fields.statusCode,
    };
    for (const key of ["runId", "requestId", "issueKey", "agentId", "stage", "errorCode", "message"] as const) {
      if (fields[key] !== undefined) entry[key] = clean(fields[key]);
    }
    if (fields.meta) {
      entry.meta = Object.fromEntries(Object.entries(fields.meta)
        .filter(([key]) => !/token|authorization|prompt|body|headers/i.test(key))
        .map(([key, value]) => [clean(key), typeof value === "string" ? clean(value) : value]));
    }
    this.entries.push(entry);
    if (this.entries.length > 200) this.entries.shift();
    if (this.options.consoleOutput ?? !process.env.VITEST) {
      const { ts, level, event: name, ...details } = entry;
      console.log(`[${ts}] ${level.toUpperCase()} ${name} ${JSON.stringify(details)}`);
    }
    this.pending = this.pending.then(() => this.append(entry)).catch(() => {});
  }

  getRecent({ runId, limit = 50 }: { runId?: string; limit?: number } = {}): BridgeLogEntry[] {
    const entries = runId === undefined ? this.entries : this.entries.filter(entry => entry.runId === runId);
    return entries.slice(-Math.max(1, Math.min(200, Number.isFinite(limit) ? Math.trunc(limit) : 50)));
  }

  flush(): Promise<void> {
    return this.pending;
  }

  private async append(entry: BridgeLogEntry): Promise<void> {
    const dir = path.dirname(this.file);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.chmod(dir, 0o700);
    const stat = await fs.stat(this.file).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (stat && (stat.mode & 0o777) !== 0o600) await fs.chmod(this.file, 0o600);
    if (stat && stat.size >= (this.options.maxBytes ?? 5 * 1024 * 1024)) {
      await fs.rename(this.file + ".1", this.file + ".2").catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      await fs.rename(this.file, this.file + ".1");
    }
    await fs.appendFile(this.file, JSON.stringify(entry) + "\n", { mode: 0o600 });
  }
}
