import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AgentApp,
  type ClientConnection,
  type NewSessionResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import {
  buildRepairPrompt,
  parseAnalysisResult,
  type AgentProbeResponse,
  type AgentSessionOption,
} from "@issue-advisor/shared";
import { AnalysisError, type RunPromptCallbacks, type RunPromptParams, type RunPromptOutput } from "./analysis-runner.js";
import { getEmptyCwdDir, type AgentRuntimeSpec } from "./config.js";

const READ_ONLY_TOOL_KINDS = new Set(["read", "search", "think"]);
const IDLE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_CANCEL_GRACE_MS = 10_000;

/**
 * Checks whether a path reported by an ACP tool call stays strictly inside the
 * isolated snapshot root (resolving symlinks when possible).
 */
export function isPathInsideSnapshot(
  rawLocationPath: string,
  snapshotRoot: string,
  snapshotRealRoot: string,
): boolean {
  const cleaned = rawLocationPath.trim();
  if (!cleaned) return true;

  // Resolve relative paths against snapshotRealRoot
  const resolvedCandidate = path.isAbsolute(cleaned)
    ? path.resolve(cleaned)
    : path.resolve(snapshotRealRoot, cleaned);

  let effectivePath = resolvedCandidate;
  try {
    effectivePath = fs.realpathSync(resolvedCandidate);
  } catch {
    // Path might not exist yet; check lexical containment against both roots
    const relOrig = path.relative(snapshotRoot, resolvedCandidate);
    const relReal = path.relative(snapshotRealRoot, resolvedCandidate);
    const inOrig = relOrig === "" || (!relOrig.startsWith("..") && !path.isAbsolute(relOrig));
    const inReal = relReal === "" || (!relReal.startsWith("..") && !path.isAbsolute(relReal));
    return inOrig || inReal;
  }

  return (
    effectivePath === snapshotRealRoot ||
    effectivePath.startsWith(`${snapshotRealRoot}${path.sep}`)
  );
}

/**
 * Converts a path inside the snapshot into a clean POSIX-style relative path.
 * Returns `""` when the path points at the snapshot root directory itself,
 * or `null` if it lies outside the snapshot.
 */
function toSnapshotRelPath(
  rawLocationPath: string,
  snapshotRoot: string,
  snapshotRealRoot: string,
): string | null {
  const cleaned = rawLocationPath.trim();
  if (!cleaned) return "";

  const resolvedCandidate = path.isAbsolute(cleaned)
    ? path.resolve(cleaned)
    : path.resolve(snapshotRealRoot, cleaned);

  let effectivePath = resolvedCandidate;
  try {
    effectivePath = fs.realpathSync(resolvedCandidate);
  } catch {
    // non-existent path: fall back to lexical relative check
  }

  for (const root of [snapshotRealRoot, snapshotRoot]) {
    const rel = path.relative(root, effectivePath);
    if (rel === "" || rel === ".") return "";
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/");
    }
  }
  return null;
}

export interface PermissionDecisionOptions {
  aborted?: boolean;
  snapshotPath?: string;
  snapshotRealPath?: string;
}

/**
 * Default-deny ACP permission decision (H4):
 * - Only explicitly allow `read`, `search`, `think` AND ONLY when every reported
 *   toolCall location stays inside the isolated snapshot directory.
 * - Reject everything else (`edit`, `delete`, `move`, `execute`, `fetch`, `other`,
 *   missing kind, or any out-of-snapshot path) by dynamically selecting `reject_*`.
 * - If aborted/cancelled, return `{ outcome: "cancelled" }` per ACP spec.
 */
export function decideReadOnlyPermission(
  params: RequestPermissionRequest,
  opts: PermissionDecisionOptions | boolean = {},
): RequestPermissionResponse {
  const normalizedOpts: PermissionDecisionOptions =
    typeof opts === "boolean" ? { aborted: opts } : opts;

  if (normalizedOpts.aborted) {
    return { outcome: { outcome: "cancelled" } };
  }

  const kind = params.toolCall?.kind;
  const options = params.options ?? [];

  const rejectResponse = (): RequestPermissionResponse => {
    const rejectOpt =
      options.find((o) => o.kind === "reject_once") ??
      options.find((o) => o.kind === "reject_always");
    if (rejectOpt) {
      return {
        outcome: {
          outcome: "selected",
          optionId: rejectOpt.optionId,
        },
      };
    }
    return { outcome: { outcome: "cancelled" } };
  };

  if (kind && READ_ONLY_TOOL_KINDS.has(kind)) {
    // H4: verify every reported location is inside the snapshot root
    const locs = params.toolCall?.locations;
    if (
      Array.isArray(locs) &&
      normalizedOpts.snapshotPath &&
      normalizedOpts.snapshotRealPath
    ) {
      for (const loc of locs) {
        if (
          loc &&
          typeof loc.path === "string" &&
          !isPathInsideSnapshot(
            loc.path,
            normalizedOpts.snapshotPath,
            normalizedOpts.snapshotRealPath,
          )
        ) {
          return rejectResponse();
        }
      }
    }

    const allowOpt =
      options.find((o) => o.kind === "allow_once") ??
      options.find((o) => o.kind === "allow_always");
    if (allowOpt) {
      return {
        outcome: {
          outcome: "selected",
          optionId: allowOpt.optionId,
        },
      };
    }
  }

  return rejectResponse();
}

interface ActivePromptCollector {
  snapshotPath: string;
  snapshotRealPath: string;
  allowedReadOnlyModes: string[];
  textAfterLastTool: string;
  allAssistantText: string;
  observedFiles: Set<string>;
  outOfScopePaths: Set<string>;
  modeEscapedTo: string | null;
  aborted: boolean;
  phase: "idle" | "tools" | "thinking" | "generating";
  onPhaseChange?: RunPromptCallbacks["onPhaseChange"];
  onToolActivity?: RunPromptCallbacks["onToolActivity"];
  onBoundaryViolation?: () => void;
}

interface SessionEntry {
  sessionId: string;
  snapshotPath: string;
  readOnlyModeApplied: string | null;
  appliedOptionsSig: string;
  busy: boolean;
  invalidated: boolean;
}

interface ManagedProcess {
  agentId: string;
  specSignature: string;
  child?: ChildProcessWithoutNullStreams;
  connection: ClientConnection;
  lastUsedAt: number;
  idleTimer?: NodeJS.Timeout;
  closed: boolean;
  activeCollectors: Map<string, ActivePromptCollector>;
  issueSessions: Map<string, SessionEntry>;
  inFlightIssues: Set<string>;
}

export type AcpTransportFactory = (spec: AgentRuntimeSpec, cwd: string) => {
  target: ReturnType<typeof ndJsonStream> | AgentApp;
  child?: ChildProcessWithoutNullStreams;
  getStderrTail?: () => string;
};

function defaultTransportFactory(spec: AgentRuntimeSpec, cwd: string) {
  const child = spawn(spec.command, spec.args, {
    cwd,
    env: { ...process.env, ...(spec.env ?? {}) },
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderrTail = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
  });

  const webWritable = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
  const webReadable = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  const stream = ndJsonStream(webWritable, webReadable);

  return {
    target: stream,
    child,
    getStderrTail: () => stderrTail,
  };
}

function isAuthErrorMessage(msg: string): boolean {
  return /auth|login|unauthorized|api.?key|credential|sign.?in|401/i.test(msg);
}

function isQuotaOrLimitErrorMessage(msg: string): boolean {
  return /usage limit|rate.?limit|quota|insufficient.?credit|billing|subscribe|switch models|429/i.test(
    msg,
  );
}

function formatAcpError(err: unknown): string {
  if (err instanceof Error) {
    const withData = err as Error & { data?: unknown };
    if (withData.data !== undefined && withData.data !== null) {
      const dataStr =
        typeof withData.data === "string"
          ? withData.data
          : JSON.stringify(withData.data);
      if (dataStr && !err.message.includes(dataStr)) {
        return `${err.message}: ${dataStr}`;
      }
    }
    return err.message;
  }
  if (err && typeof err === "object") {
    const obj = err as { message?: unknown; data?: unknown };
    const parts: string[] = [];
    if (typeof obj.message === "string" && obj.message.trim()) {
      parts.push(obj.message.trim());
    }
    if (typeof obj.data === "string" && obj.data.trim()) {
      parts.push(obj.data.trim());
    } else if (obj.data && typeof obj.data === "object") {
      const dataObj = obj.data as { details?: unknown; message?: unknown };
      if (typeof dataObj.details === "string" && dataObj.details.trim()) {
        parts.push(dataObj.details.trim());
      } else if (typeof dataObj.message === "string" && dataObj.message.trim()) {
        parts.push(dataObj.message.trim());
      } else {
        try {
          parts.push(JSON.stringify(obj.data));
        } catch {
          // ignore
        }
      }
    }
    if (parts.length > 0) return parts.join(": ");
  }
  return String(err);
}

function extractToolFilePaths(update: SessionUpdate): string[] {
  const paths: string[] = [];
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    const locs = update.locations;
    if (Array.isArray(locs)) {
      for (const loc of locs) {
        if (loc && typeof loc.path === "string" && loc.path.trim()) {
          paths.push(loc.path.trim());
        }
      }
    }
  }
  return paths;
}

function extractNonModeSelectOptions(sessionResp: NewSessionResponse): AgentSessionOption[] {
  const out: AgentSessionOption[] = [];
  for (const opt of sessionResp.configOptions ?? []) {
    if (opt.type !== "select") continue;
    // Security invariant: NEVER expose mode selector as a user-mutable session option
    if (opt.category === "mode" || opt.id.toLowerCase() === "mode") continue;
    const flatChoices: Array<{ value: string; name: string; description?: string }> = [];
    for (const o of opt.options ?? []) {
      if ("value" in o && typeof o.value === "string") {
        flatChoices.push({
          value: o.value,
          name: typeof o.name === "string" ? o.name : o.value,
          description: typeof o.description === "string" ? o.description : undefined,
        });
      } else if ("options" in o && Array.isArray(o.options)) {
        for (const inner of o.options) {
          if (typeof inner.value === "string") {
            flatChoices.push({
              value: inner.value,
              name: typeof inner.name === "string" ? inner.name : inner.value,
              description: typeof inner.description === "string" ? inner.description : undefined,
            });
          }
        }
      }
    }
    if (flatChoices.length > 0) {
      out.push({
        id: opt.id,
        name: typeof opt.name === "string" ? opt.name : opt.id,
        category: typeof opt.category === "string" ? opt.category : undefined,
        currentValue: opt.currentValue,
        options: flatChoices,
      });
    }
  }
  return out;
}

function extractAvailableReadOnlyModes(
  sessionResp: NewSessionResponse,
  candidates: string[],
): string[] {
  const found = new Set<string>();
  const modeConfig = (sessionResp.configOptions ?? []).find(
    (opt) => opt.type === "select" && (opt.category === "mode" || opt.id === "mode"),
  );
  if (modeConfig && modeConfig.type === "select") {
    for (const o of modeConfig.options ?? []) {
      if ("value" in o && typeof o.value === "string" && candidates.includes(o.value)) {
        found.add(o.value);
      } else if ("options" in o && Array.isArray(o.options)) {
        for (const inner of o.options) {
          if (typeof inner.value === "string" && candidates.includes(inner.value)) {
            found.add(inner.value);
          }
        }
      }
    }
  }
  if (modeConfig) return Array.from(found);
  for (const m of sessionResp.modes?.availableModes ?? []) {
    if (candidates.includes(m.id)) found.add(m.id);
  }
  return Array.from(found);
}

export interface AcpClientPoolOptions {
  initializeTimeoutMs?: number;
  probeTimeoutMs?: number;
  setupTimeoutMs?: number;
  transportFactory?: AcpTransportFactory;
  cancelGraceMs?: number;
}

export class AcpClientPool {
  // Single-flight process map keyed by agentId (H2)
  private pool = new Map<string, { sig: string; promise: Promise<ManagedProcess>; proc?: ManagedProcess }>();
  private readonly transportFactory: AcpTransportFactory;
  private readonly timeouts: AcpClientPoolOptions;
  private readonly cancelGraceMs: number;

  constructor(options: AcpClientPoolOptions | AcpTransportFactory = {}) {
    this.timeouts = typeof options === "function" ? {} : options;
    if (typeof options === "function") {
      this.transportFactory = options;
      this.cancelGraceMs = DEFAULT_CANCEL_GRACE_MS;
    } else {
      this.transportFactory = options.transportFactory ?? defaultTransportFactory;
      this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    }
  }

  private async boundedRpc<T>(proc: ManagedProcess, work: Promise<T>, milliseconds: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new AnalysisError("analysis_timeout", "ACP 连接或会话配置超时，请重试。"));
          this.disposeProcessByRef(proc);
        }, Math.max(1, milliseconds));
        timer.unref();
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  private touchProcess(proc: ManagedProcess): void {
    proc.lastUsedAt = Date.now();
    if (proc.idleTimer) clearTimeout(proc.idleTimer);
    proc.idleTimer = setTimeout(() => {
      if (proc.activeCollectors.size === 0 && proc.inFlightIssues.size === 0) {
        this.disposeProcessByRef(proc);
      }
    }, IDLE_TTL_MS);
    proc.idleTimer.unref();
  }

  /**
   * Disposes a specific ManagedProcess instance by object identity so stale timers
   * or concurrent restarts can never accidentally kill a newer process (H2).
   */
  disposeProcessByRef(proc: ManagedProcess): void {
    if (proc.closed) return;
    proc.closed = true;
    if (proc.idleTimer) clearTimeout(proc.idleTimer);
    const current = this.pool.get(proc.agentId);
    if (current?.proc === proc) {
      this.pool.delete(proc.agentId);
    }
    try {
      proc.connection.close();
    } catch {
      // ignore
    }
    if (proc.child && !proc.child.killed) {
      proc.child.kill("SIGTERM");
      setTimeout(() => {
        if (proc.child?.exitCode === null && proc.child.signalCode === null) proc.child.kill("SIGKILL");
      }, 2000).unref();
    }
  }

  disposeAll(): void {
    for (const [id, entry] of Array.from(this.pool.entries())) {
      this.pool.delete(id);
      if (entry.proc) {
        this.disposeProcessByRef(entry.proc);
      } else {
        entry.promise.then((p) => this.disposeProcessByRef(p)).catch(() => {});
      }
    }
  }

  private async getOrStartProcess(spec: AgentRuntimeSpec): Promise<ManagedProcess> {
    const sig = JSON.stringify({
      command: spec.command,
      args: spec.args,
      env: spec.env ?? {},
    });

    const existing = this.pool.get(spec.id);
    if (existing && existing.sig === sig && !existing.proc?.closed) {
      const proc = await existing.promise;
      if (!proc.closed) {
        this.touchProcess(proc);
        return proc;
      }
    } else if (existing?.proc) {
      this.disposeProcessByRef(existing.proc);
    } else if (existing) {
      void existing.promise.then(proc => this.disposeProcessByRef(proc)).catch(() => {});
    }

    const startPromise = this.spawnAndInitializeProcess(spec, sig);
    const record: { sig: string; promise: Promise<ManagedProcess>; proc?: ManagedProcess } = {
      sig,
      promise: startPromise,
    };
    this.pool.set(spec.id, record);

    try {
      const proc = await startPromise;
      if (this.pool.get(spec.id) === record) {
        record.proc = proc;
      }
      this.touchProcess(proc);
      return proc;
    } catch (err) {
      if (this.pool.get(spec.id) === record) {
        this.pool.delete(spec.id);
      }
      throw err;
    }
  }

  private async spawnAndInitializeProcess(
    spec: AgentRuntimeSpec,
    sig: string,
  ): Promise<ManagedProcess> {
    // Stable process cwd that is never discarded between runs
    const stableCwd = getEmptyCwdDir();
    await fsPromises.mkdir(stableCwd, { recursive: true, mode: 0o700 });

    const activeCollectors = new Map<string, ActivePromptCollector>();
    const issueSessions = new Map<string, SessionEntry>();
    const transport = this.transportFactory(spec, stableCwd);

    const app = client({ name: "github-issue-advisor-bridge" })
      .onRequest(methods.client.session.requestPermission, ({ params, signal }) => {
        const collector = activeCollectors.get(params.sessionId);
        return decideReadOnlyPermission(params, {
          aborted: signal.aborted || Boolean(collector?.aborted),
          snapshotPath: collector?.snapshotPath,
          snapshotRealPath: collector?.snapshotRealPath,
        });
      })
      .onNotification(methods.client.session.update, ({ params }: { params: SessionNotification }) => {
        const collector = activeCollectors.get(params.sessionId);
        const update = params.update;

        // M6: detect mid-session mode changes away from read-only
        if (update.sessionUpdate === "current_mode_update") {
          const newMode = update.currentModeId;
          for (const entry of issueSessions.values()) {
            if (entry.sessionId === params.sessionId && !spec.readOnlyModeCandidates.includes(newMode)) {
              entry.invalidated = true;
            }
          }
          if (collector && !collector.allowedReadOnlyModes.includes(newMode)) {
            collector.modeEscapedTo = newMode;
            collector.onBoundaryViolation?.();
          }
          return;
        }

        if (update.sessionUpdate === "config_option_update") {
          const modeOpt = (update.configOptions ?? []).find(
            (opt) => opt.type === "select" && (opt.category === "mode" || opt.id === "mode"),
          );
          if (modeOpt && modeOpt.type === "select" && !spec.readOnlyModeCandidates.includes(modeOpt.currentValue)) {
            for (const entry of issueSessions.values()) {
              if (entry.sessionId === params.sessionId) entry.invalidated = true;
            }
            if (collector) {
              collector.modeEscapedTo = modeOpt.currentValue;
              collector.onBoundaryViolation?.();
            }
          }
          return;
        }

        if (!collector) return;

        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          if (update.sessionUpdate === "tool_call") {
            collector.textAfterLastTool = "";
            collector.phase = "tools";
          }
          const paths = extractToolFilePaths(update);
          const relFiles: string[] = [];
          for (const p of paths) {
            // H4: detect out-of-snapshot file accesses even when agent bypasses requestPermission
            if (!isPathInsideSnapshot(p, collector.snapshotPath, collector.snapshotRealPath)) {
              collector.outOfScopePaths.add(p);
              collector.onBoundaryViolation?.();
            } else {
              const rel = toSnapshotRelPath(p, collector.snapshotPath, collector.snapshotRealPath);
              if (rel) {
                relFiles.push(rel);
                collector.observedFiles.add(rel);
              }
            }
          }
          const rawTitle = typeof update.title === "string" ? update.title.trim() : "";
          // Suppress empty tool_call_update status ticks that carry neither title nor file paths
          if (update.sessionUpdate === "tool_call_update" && !rawTitle && relFiles.length === 0) {
            return;
          }
          for (const filePath of relFiles.length ? relFiles : [undefined]) {
            collector.onToolActivity?.({
              title: rawTitle || (filePath ? `读取 ${filePath}` : "查阅代码"),
              kind: update.kind ?? undefined,
              filePath,
              filesReadCount: collector.observedFiles.size,
            });
          }
        } else if (update.sessionUpdate === "agent_thought_chunk") {
          if (collector.phase !== "thinking") {
            collector.phase = "thinking";
            collector.onPhaseChange?.("Agent 正在推理分析代码与 Issue...");
          }
        } else if (update.sessionUpdate === "agent_message_chunk") {
          if (update.content.type === "text" && update.content.text) {
            if (collector.phase !== "generating") {
              collector.phase = "generating";
              collector.onPhaseChange?.("Agent 正在生成结构化处理建议...");
            }
            collector.textAfterLastTool += update.content.text;
            collector.allAssistantText += update.content.text;
          }
        }
      });

    const connection =
      "writable" in transport.target
        ? app.connect(transport.target)
        : app.connect(transport.target);

    const managed: ManagedProcess = {
      agentId: spec.id,
      specSignature: sig,
      child: transport.child,
      connection,
      lastUsedAt: Date.now(),
      closed: false,
      activeCollectors,
      issueSessions,
      inFlightIssues: new Set(),
    };

    connection.closed.then(() => {
      managed.closed = true;
      const cur = this.pool.get(spec.id);
      if (cur?.proc === managed) {
        this.pool.delete(spec.id);
      }
    });

    try {
      const initResp = await this.boundedRpc(managed, connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: {
            readTextFile: false,
            writeTextFile: false,
          },
          terminal: false,
        },
        clientInfo: {
          name: "github-issue-advisor-bridge",
          version: "0.1.0",
        },
      }), this.timeouts.initializeTimeoutMs ?? 15_000);

      if (!initResp) {
        throw new Error("Empty initialize response from ACP agent");
      }
    } catch (err) {
      this.disposeProcessByRef(managed);
      if (err instanceof AnalysisError) throw err;
      const stderr = transport.getStderrTail?.() ?? "";
      const message = formatAcpError(err);
      if (isAuthErrorMessage(`${message} ${stderr}`)) {
        throw new AnalysisError(
          "agent_auth_required",
          `Agent (${spec.label}) 需要先在终端完成登录鉴权`,
          `请在终端运行 ${spec.command} 完成登录后重试。`,
        );
      }
      throw new AnalysisError(
        "agent_not_found",
        `启动 ACP Agent (${spec.label}) 失败：${message}`,
        stderr ? `stderr: ${stderr.slice(-300)}` : `请确认命令 "${spec.command}" 已正确安装。`,
      );
    }

    return managed;
  }

  private async ensureReadOnlyMode(
    proc: ManagedProcess,
    sessionId: string,
    sessionResp: NewSessionResponse,
    spec: AgentRuntimeSpec,
  ): Promise<string> {
    const candidates = spec.readOnlyModeCandidates;

    // 1. Prefer modern ACP configOptions (category === "mode" || id === "mode")
    const modeConfig = (sessionResp.configOptions ?? []).find(
      (opt) => opt.type === "select" && (opt.category === "mode" || opt.id === "mode"),
    );

    if (modeConfig && modeConfig.type === "select") {
      const flatValues: string[] = [];
      for (const o of modeConfig.options ?? []) {
        if ("value" in o && typeof o.value === "string") {
          flatValues.push(o.value);
        } else if ("options" in o && Array.isArray(o.options)) {
          for (const inner of o.options) {
            if (typeof inner.value === "string") flatValues.push(inner.value);
          }
        }
      }

      const target = candidates.find((c) => flatValues.includes(c));
      if (target) {
        if (modeConfig.currentValue === target) {
          return target;
        }
        const setResp = await proc.connection.agent.request(
          methods.agent.session.setConfigOption,
          {
            sessionId,
            configId: modeConfig.id,
            value: target,
          },
        );
        const updatedOpt = (setResp.configOptions ?? []).find(
          (opt) => opt.id === modeConfig.id,
        );
        if (updatedOpt && updatedOpt.type === "select" && updatedOpt.currentValue === target) {
          return target;
        }
      }
    }

    // 2. Fallback to legacy ACP session.modes
    const legacyModes = sessionResp.modes;
    if (!modeConfig && legacyModes && Array.isArray(legacyModes.availableModes)) {
      const availableIds = legacyModes.availableModes.map((m) => m.id);
      const target = candidates.find((c) => availableIds.includes(c));
      if (target) {
        if (legacyModes.currentModeId === target) {
          return target;
        }
        // Per ACP v1 spec, setMode returns empty object on success and throws on rejection
        await proc.connection.agent.request(methods.agent.session.setMode, {
          sessionId,
          modeId: target,
        });
        return target;
      }
    }

    throw new AnalysisError(
      "readonly_unverified",
      `Agent (${spec.label}) 未提供可验证的只读模式（期望：${candidates.join(" / ")}）`,
      "请在设置中切换到支持只读模式的 Agent。",
    );
  }

  /**
   * Probes an ACP Agent's selectable non-mode session configOptions (e.g. model, speed,
   * thought_level) using an empty CWD so no user repository is touched.
   */
  async probeAgentOptions(spec: AgentRuntimeSpec): Promise<AgentProbeResponse> {
    const emptyCwd = getEmptyCwdDir();
    await fsPromises.mkdir(emptyCwd, { recursive: true, mode: 0o700 });
    const emptyReal = await fsPromises.realpath(emptyCwd).catch(() => emptyCwd);
    const proc = await this.getOrStartProcess(spec);

    const deadline = Date.now() + (this.timeouts.probeTimeoutMs ?? 15_000);
    const newResp = await this.boundedRpc(proc, proc.connection.agent.request(methods.agent.session.new, {
      cwd: emptyReal,
      mcpServers: [],
    }), deadline - Date.now());

    const options = extractNonModeSelectOptions(newResp);
    const readOnlyModes = extractAvailableReadOnlyModes(newResp, spec.readOnlyModeCandidates);

    // Best-effort close probe session if agent supports it (ignore unsupported method errors)
    const sessionMethods = methods.agent.session as Record<string, string>;
    if (sessionMethods.close) {
      await this.boundedRpc(proc, proc.connection.agent
        .request(sessionMethods.close as never, { sessionId: newResp.sessionId } as never)
        .catch(() => {}), deadline - Date.now());
    }

    return {
      agentId: spec.id,
      options,
      readOnlyModes,
    };
  }

  /**
   * Applies user-configured non-mode ACP session options (e.g. model, speed, thought_level)
   * strictly AFTER read-only mode has been established, and verifies mode never escapes.
   */
  private async applySafeSessionOptions(
    proc: ManagedProcess,
    sessionId: string,
    sessionResp: NewSessionResponse,
    spec: AgentRuntimeSpec,
    requestedOptions: Record<string, string> | undefined,
    appliedMode: string,
  ): Promise<void> {
    if (!requestedOptions) return;
    const originalMode = sessionResp.configOptions?.find((opt) => opt.category === "mode" || opt.id === "mode");
    const safeCatalog = extractNonModeSelectOptions(sessionResp);
    const catalogById = new Map(safeCatalog.map((o) => [o.id, o]));

    for (const [optId, rawVal] of Object.entries(requestedOptions)) {
      if (optId.toLowerCase() === "mode") continue;
      const optDef = catalogById.get(optId);
      if (!optDef) continue;
      const desired = rawVal.trim();
      if (!desired || desired === optDef.currentValue) continue;
      if (!optDef.options.some((choice) => choice.value === desired)) continue;

      const setResp = await proc.connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId,
        configId: optId,
        value: desired,
      });

      // Re-verify read-only mode invariant wasn't perturbed by changing another configOption
      const modeOpt = (setResp.configOptions ?? []).find(
        (opt) => opt.type === "select" && (opt.category === "mode" || opt.id === "mode"),
      );
      if (
        (originalMode && (modeOpt?.id !== originalMode.id || modeOpt?.currentValue !== appliedMode)) ||
        (modeOpt && !spec.readOnlyModeCandidates.includes(String(modeOpt.currentValue)))
      ) {
        throw new AnalysisError(
          "readonly_unverified",
          `应用会话选项 ${optId}=${desired} 后只读模式无法确认（${modeOpt?.currentValue ?? "未知"}），已中止分析。`,
        );
      }
    }
  }

  async runAnalysisPrompt(params: RunPromptParams): Promise<RunPromptOutput> {
    const {
      spec,
      issueKey,
      snapshotPath,
      promptText,
      timeoutMs,
      sessionOptions,
      signal,
      callbacks,
    } = params;

    // M2: check pre-aborted signal immediately before spawning or prompting
    if (signal?.aborted) {
      throw new AnalysisError("analysis_cancelled", "分析已取消");
    }

    const snapshotOriginalRoot = path.resolve(snapshotPath);
    const snapshotRealRoot = await fsPromises
      .realpath(snapshotOriginalRoot)
      .catch(() => snapshotOriginalRoot);

    const onTimeout = (error: unknown) => {
      if (error instanceof AnalysisError && error.code === "analysis_timeout") {
        callbacks?.onDiagnostic?.("acp.timeout", { level: "warn", errorCode: error.code });
      }
    };
    const proc = await this.getOrStartProcess(spec).catch(error => {
      onTimeout(error);
      throw error;
    });

    // H2: reserve inFlightIssues synchronously before any await
    if (proc.inFlightIssues.has(issueKey)) {
      throw new AnalysisError(
        "internal_error",
        "该 Issue 正在分析中，请等待当前分析完成或先取消。",
      );
    }
    proc.inFlightIssues.add(issueKey);

    let sessionEntry = proc.issueSessions.get(issueKey);

    try {
      if (signal?.aborted) {
        throw new AnalysisError("analysis_cancelled", "分析已取消");
      }

      const optionsSig = JSON.stringify(
        Object.entries(sessionOptions ?? {})
          .filter(([k]) => k.toLowerCase() !== "mode")
          .sort(([a], [b]) => a.localeCompare(b)),
      );

      // M6: Reuse session ONLY if snapshot & session options match, not invalidated, and readOnly policy still satisfied
      const canReuse =
        Boolean(sessionEntry) &&
        !sessionEntry!.invalidated &&
        sessionEntry!.snapshotPath === snapshotOriginalRoot &&
        sessionEntry!.appliedOptionsSig === optionsSig &&
        sessionEntry!.readOnlyModeApplied !== null;

      if (!canReuse) {
        const deadline = Date.now() + (this.timeouts.setupTimeoutMs ?? 20_000);
        const newResp = await this.boundedRpc(proc, proc.connection.agent.request(methods.agent.session.new, {
          cwd: snapshotRealRoot,
          mcpServers: [],
        }), deadline - Date.now());

        sessionEntry = {
          sessionId: newResp.sessionId,
          snapshotPath: snapshotOriginalRoot,
          readOnlyModeApplied: null,
          appliedOptionsSig: optionsSig,
          busy: false,
          invalidated: false,
        };
        proc.issueSessions.set(issueKey, sessionEntry);
        try {
          sessionEntry.readOnlyModeApplied = await this.boundedRpc(proc, this.ensureReadOnlyMode(
            proc, newResp.sessionId, newResp, spec,
          ), deadline - Date.now());
          await this.boundedRpc(proc, this.applySafeSessionOptions(
            proc, newResp.sessionId, newResp, spec, sessionOptions,
            sessionEntry.readOnlyModeApplied,
          ), deadline - Date.now());
          if (sessionEntry.invalidated) {
            throw new AnalysisError("readonly_unverified", "配置会话期间 Agent 离开了只读模式。");
          }
        } catch (error) {
          proc.issueSessions.delete(issueKey);
          throw error;
        }
      }

      sessionEntry!.busy = true;
      const sessionId = sessionEntry!.sessionId;
      callbacks?.onDiagnostic?.("acp.session", { meta: { reused: canReuse, readOnlyMode: sessionEntry!.readOnlyModeApplied } });
      callbacks?.onSessionReady?.(sessionEntry!.readOnlyModeApplied);

      let timedOut = false;
      let boundaryAborted = false;
      let resolveHardDeadline: ((err: AnalysisError) => void) | null = null;
      let graceTimer: NodeJS.Timeout | undefined;

      const scheduleHardKill = (reasonErr: AnalysisError) => {
        if (graceTimer) return;
        graceTimer = setTimeout(() => {
          // H1: agent ignored cancel -> force dispose process so awaiting prompt cannot hang forever
          this.disposeProcessByRef(proc);
          resolveHardDeadline?.(reasonErr);
        }, this.cancelGraceMs);
        graceTimer.unref();
      };

      const cancelSession = (reasonErr: AnalysisError) => {
        collector.aborted = true;
        proc.connection.agent
          .notify(methods.agent.session.cancel, { sessionId })
          .catch(() => {});
        scheduleHardKill(reasonErr);
      };

      const collector: ActivePromptCollector = {
        snapshotPath: snapshotOriginalRoot,
        snapshotRealPath: snapshotRealRoot,
        allowedReadOnlyModes: spec.readOnlyModeCandidates,
        textAfterLastTool: "",
        allAssistantText: "",
        observedFiles: new Set<string>(),
        outOfScopePaths: new Set<string>(),
        modeEscapedTo: null,
        aborted: false,
        phase: "idle",
        onPhaseChange: callbacks?.onPhaseChange,
        onToolActivity: callbacks?.onToolActivity,
        onBoundaryViolation: () => {
          callbacks?.onDiagnostic?.("acp.boundary_violation", { level: "warn", errorCode: "readonly_unverified" });
          boundaryAborted = true;
          sessionEntry!.invalidated = true;
          cancelSession(
            new AnalysisError(
              "readonly_unverified",
              "检测到越界文件访问或模式切换，已中止本次分析。",
            ),
          );
        },
      };
      proc.activeCollectors.set(sessionId, collector);

      const onAbort = () =>
        cancelSession(new AnalysisError("analysis_cancelled", "分析已取消"));
      signal?.addEventListener("abort", onAbort, { once: true });

      const timeoutErr = new AnalysisError(
        "analysis_timeout",
        `ACP Agent 分析超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`,
        "Agent 未在规定时间内完成，已中止本次请求。",
      );
      const timer = setTimeout(() => {
        timedOut = true;
        cancelSession(timeoutErr);
      }, timeoutMs);
      timer.unref();

      let snapshotWarning: string | null = null;
      const executePrompt = async (
        text: string,
      ): Promise<{ afterLastTool: string; allText: string }> => {
        if (signal?.aborted) {
          throw new AnalysisError("analysis_cancelled", "分析已取消");
        }
        collector.textAfterLastTool = "";
        collector.allAssistantText = "";
        collector.phase = "idle";

        const hardDeadlinePromise = new Promise<never>((_resolve, reject) => {
          resolveHardDeadline = reject;
        });

        try {
          await Promise.race([
            proc.connection.agent.request(methods.agent.session.prompt, {
              sessionId,
              prompt: [{ type: "text", text }],
            }),
            hardDeadlinePromise,
          ]);
        } catch (err) {
          if (err instanceof AnalysisError) {
            throw err;
          }
          const msg = formatAcpError(err);
          if (timedOut) {
            throw timeoutErr;
          }
          if (signal?.aborted) {
            throw new AnalysisError("analysis_cancelled", "分析已取消");
          }
          if (boundaryAborted) {
            // Let outer handler surface boundary warning cleanly
            return {
              afterLastTool: collector.textAfterLastTool.trim(),
              allText: collector.allAssistantText.trim(),
            };
          }
          if (isAuthErrorMessage(msg)) {
            proc.issueSessions.delete(issueKey);
            throw new AnalysisError(
              "agent_auth_required",
              `Agent (${spec.label}) 鉴权失败。`,
              `请在终端完成 ${spec.command} 登录后重试，或在设置中切换其他可用 Agent。`,
            );
          }
          if (isQuotaOrLimitErrorMessage(msg)) {
            proc.issueSessions.delete(issueKey);
            throw new AnalysisError(
              "agent_auth_required",
              `Agent (${spec.label}) 触发额度或限流限制。`,
              `可在设置中切换其他已安装的 ACP Agent，或在终端切换 ${spec.command} 的模型/登录账号后重试。`,
            );
          }
          proc.issueSessions.delete(issueKey);
          // Provider payloads can contain the entire serialized prompt. Keep them local to classification.
          throw new AnalysisError("internal_error", `ACP Agent (${spec.label}) 执行失败，请重试。`);
        } finally {
          resolveHardDeadline = null;
          try {
            snapshotWarning = await params.checkSnapshotAfterPrompt();
          } catch (error) {
            sessionEntry!.invalidated = true;
            if (!timedOut && !signal?.aborted) throw error;
          }
          if (snapshotWarning) sessionEntry!.invalidated = true;
        }

        if (timedOut) throw timeoutErr;
        if (signal?.aborted) {
          throw new AnalysisError("analysis_cancelled", "分析已取消");
        }

        return {
          afterLastTool: collector.textAfterLastTool.trim(),
          allText: collector.allAssistantText.trim(),
        };
      };

      const parsePromptOutput = (output: { afterLastTool: string; allText: string }) => {
        if (output.afterLastTool) {
          const parsedAfter = parseAnalysisResult(output.afterLastTool);
          if (parsedAfter.ok) return parsedAfter;
          if (output.allText && output.allText !== output.afterLastTool) {
            const parsedAll = parseAnalysisResult(output.allText);
            if (parsedAll.ok) return parsedAll;
          }
          return parsedAfter;
        }
        return parseAnalysisResult(output.allText);
      };

      try {
        const buildSecurityWarnings = (): string[] => {
          const warnings: string[] = snapshotWarning ? [snapshotWarning] : [];
          if (collector.outOfScopePaths.size > 0) {
            warnings.push(
              `检测到 Agent 尝试访问隔离快照外路径（${Array.from(collector.outOfScopePaths).slice(0, 3).join(", ")}），已触发拦截。`,
            );
          }
          if (collector.modeEscapedTo) {
            warnings.push(
              `检测到 Agent 会话中途离开只读模式（切至 ${collector.modeEscapedTo}），已作废该会话。`,
            );
          }
          return warnings;
        };

        const firstOutput = await executePrompt(promptText);
        const warningsAfterFirst = buildSecurityWarnings();
        if (boundaryAborted && warningsAfterFirst.length > 0) {
          throw new AnalysisError(
            "readonly_unverified",
            warningsAfterFirst.join(" "),
            "为防止敏感文件泄露，本次分析已中止。",
          );
        }

        const parsedFirst = parsePromptOutput(firstOutput);
        if (parsedFirst.ok) {
          return {
            result: parsedFirst.data,
            acpSessionId: sessionId,
            observedFiles: Array.from(collector.observedFiles),
            readOnlyModeApplied: sessionEntry!.readOnlyModeApplied,
            securityWarnings: warningsAfterFirst,
          };
        }

        if (snapshotWarning) throw new AnalysisError("snapshot_dirty", snapshotWarning);

        // Single repair turn inside the same ACP session
        callbacks?.onDiagnostic?.("acp.repair", { stage: "analyzing" });
        callbacks?.onRepairing?.(parsedFirst.error);
        const repairedOutput = await executePrompt(buildRepairPrompt(parsedFirst.error));
        const warningsAfterRepair = buildSecurityWarnings();
        if (boundaryAborted && warningsAfterRepair.length > 0) {
          throw new AnalysisError(
            "readonly_unverified",
            warningsAfterRepair.join(" "),
            "为防止敏感文件泄露，本次分析已中止。",
          );
        }

        const parsedSecond = parsePromptOutput(repairedOutput);
        if (parsedSecond.ok) {
          return {
            result: parsedSecond.data,
            acpSessionId: sessionId,
            observedFiles: Array.from(collector.observedFiles),
            readOnlyModeApplied: sessionEntry!.readOnlyModeApplied,
            securityWarnings: warningsAfterRepair,
          };
        }

        throw new AnalysisError(
          "json_repair_failed",
          `模型返回格式未能通过校验（自动修复 1 次后仍失败）：${parsedSecond.error}`,
          "可点击重试，或在设置中切换其他已验证 Agent。",
        );
      } finally {
        clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        signal?.removeEventListener("abort", onAbort);
        proc.activeCollectors.delete(sessionId);
        if (sessionEntry) sessionEntry.busy = false;
      }
    } catch (error) {
      onTimeout(error);
      throw error;
    } finally {
      proc.inFlightIssues.delete(issueKey);
      if (!proc.closed) this.touchProcess(proc);
    }
  }
}
