import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import {
  AnalyzeRequestSchema,
  REPO_SLUG_REGEX,
  buildAnalysisPrompt,
  normalizeAndVerifyDiff,
  type AgentProbeResponse,
  type AnalysisResult,
  type AnalyzeErrorCode,
  type AnalyzeSseEvent,
  type BridgeHealth,
  type IssueSnapshot,
  type RepoContext,
} from "@issue-advisor/shared";
import { AcpClientPool, type AcpTransportFactory } from "./acp-client.js";
import {
  getAllAgentSpecs,
  getConfigPath,
  getLogPath,
  loadOrCreateConfig,
  readConfigFile,
  loadOrCreateToken,
  probeAvailableAgents,
  saveConfig,
  type BridgeConfigFile,
} from "./config.js";
import { BridgeLogger, sanitizeLogText } from "./logger.js";
import { AnalysisError } from "./analysis-runner.js";
import { cliOptionsError, probeCli, runCliAnalysis } from "./cli-client.js";
import { fetchIssueWithFallback, isGhAuthenticated } from "./issue.js";
import { runPresearch } from "./presearch.js";
import {
  RepoResolver,
  buildIssueOnlyRepoContext,
  cloneRepoToCache,
  discardSnapshot,
  prepareIsolatedSnapshot,
  pruneSnapshots,
  verifySnapshotClean,
} from "./repo.js";
import { applyCorsHeaders, validateRequestSecurity } from "./security.js";
import { verifyAndEnrichResult } from "./verify.js";

const BRIDGE_VERSION = "0.1.0";
const RUN_TTL_MS = 30 * 60 * 1000;
const SSE_HEARTBEAT_MS = 15_000;

const IssueRequestSchema = z.object({
  owner: z.string().regex(REPO_SLUG_REGEX),
  repo: z.string().regex(REPO_SLUG_REGEX),
  number: z.number().int().positive(),
});

const RepoResolveRequestSchema = z.object({
  owner: z.string().regex(REPO_SLUG_REGEX),
  repo: z.string().regex(REPO_SLUG_REGEX),
});

// HTTP config updates ONLY allow selecting an existing preset/custom agentId
// and non-mode ACP session options (e.g. model, speed, thought_level).
// Executable command/args, scanRoots, and read-only `mode` can NEVER be mutated over HTTP.
const ConfigUpdateSchema = z.object({
  selectedAgentId: z.string().min(1),
  agentSessionOptions: z.record(z.string()).optional(),
});

const AgentProbeRequestSchema = z.object({
  agentId: z.string().min(1).optional(),
  forceRefresh: z.boolean().optional(),
});

interface RunRecord {
  task?: Promise<void>;
  runId: string;
  issueKey: string;
  status: "running" | "completed" | "error";
  abortController: AbortController;
  subscribers: Set<ServerResponse>;
  startedEvent: Extract<AnalyzeSseEvent, {type: "run_started"}>;
  readFiles: string[];
  filesReadCount: number;
  lastRepoEvent?: AnalyzeSseEvent;
  lastPresearchEvent?: AnalyzeSseEvent;
  lastProgressEvent?: AnalyzeSseEvent;
  latestResult?: {
    runId: string;
    issueSnapshot: IssueSnapshot;
    result: AnalysisResult;
    repoContext: RepoContext;
    acpSessionId: string | null;
    agentId: string;
    elapsedMs: number;
    supplement: string | null;
  };
  latestError?: {
    code: AnalyzeErrorCode;
    message: string;
    hint?: string;
  };
  updatedAt: number;
}

export interface BridgeServerOptions {
  logger?: BridgeLogger;
  port?: number;
  token?: string;
  nativeToken?: string;
  config?: BridgeConfigFile;
  transportFactory?: AcpTransportFactory;
  cancelGraceMs?: number;
  idleExitMs?: number;
  onIdle?: () => void;
  cloneFn?: typeof cloneRepoToCache;
}

export interface BridgeServerHandle {
  server: http.Server;
  port: number;
  token: string;
  config: BridgeConfigFile;
  close: () => Promise<void>;
}

async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    const interrupted = () => reject(new Error("Request body interrupted"));
    req.once("aborted", interrupted);
    req.once("close", () => { if (!req.complete) interrupted(); });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, corsOrigin?: string): void {
  applyCorsHeaders(res, corsOrigin);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function writeSseEvent(res: ServerResponse, event: AnalyzeSseEvent): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function startSseHeartbeat(res: ServerResponse): () => void {
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(timer);
      return;
    }
    res.write(": keepalive\n\n");
  }, SSE_HEARTBEAT_MS);
  timer.unref();
  const stop = () => clearInterval(timer);
  res.once("close", stop);
  res.once("finish", stop);
  return stop;
}

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new AnalysisError("analysis_cancelled", "分析已取消");
  }
}

export async function startBridgeServer(
  options: BridgeServerOptions = {},
): Promise<BridgeServerHandle> {
  let config = options.config ?? (await loadOrCreateConfig());
  let activePort = options.port ?? config.port;
  const token = options.token ?? (await loadOrCreateToken()).token;
  const logger = options.logger ?? new BridgeLogger();
  logger.redactSecrets(token, options.nativeToken);
  const repoResolver = new RepoResolver();
  const acpPool = new AcpClientPool({
    transportFactory: options.transportFactory,
    cancelGraceMs: options.cancelGraceMs,
  });
  const doClone = options.cloneFn ?? cloneRepoToCache;

  const activeSnapshotPaths = new Set<string>();
  let configWrites = Promise.resolve();
  const runsById = new Map<string, RunRecord>();
  const latestRunByIssue = new Map<string, RunRecord>();
  let lastActivityAt = Date.now();
  const activeClones = new Map<string, AbortController>();
  const probeCache = new Map<string, { data: AgentProbeResponse; cachedAt: number }>();
  const PROBE_CACHE_TTL_MS = 5 * 60 * 1000;

  const pruneExpiredRuns = () => {
    const now = Date.now();
    for (const [issueKey, run] of Array.from(latestRunByIssue.entries())) {
      if (run.status !== "running" && now - run.updatedAt > RUN_TTL_MS) {
        latestRunByIssue.delete(issueKey);
        runsById.delete(run.runId);
      }
    }
    for (const [id, run] of Array.from(runsById.entries())) {
      if (run.status !== "running" && now - run.updatedAt > RUN_TTL_MS) {
        runsById.delete(id);
      }
    }
  };

  const broadcast = (run: RunRecord, event: AnalyzeSseEvent) => {
    lastActivityAt = Date.now();
    if (event.type === "repo_resolved") run.lastRepoEvent = event;
    else if (event.type === "presearch") run.lastPresearchEvent = event;
    else if (event.type === "status" || event.type === "tool_activity") {
      run.lastProgressEvent = event;
    }

    if (event.type === "tool_activity") {
      run.filesReadCount = event.filesReadCount;
      if (event.filePath && !run.readFiles.includes(event.filePath)) {
        run.readFiles.push(event.filePath);
        if (run.readFiles.length > 12) run.readFiles.shift();
      }
    }

    for (const sub of Array.from(run.subscribers)) {
      if (sub.writableEnded || sub.destroyed) {
        run.subscribers.delete(sub);
      } else {
        writeSseEvent(sub, event);
      }
    }
  };

  const attachSseSubscriber = (run: RunRecord, res: ServerResponse, corsOrigin?: string) => {
    applyCorsHeaders(res, corsOrigin);
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    const stopHeartbeat = startSseHeartbeat(res);
    run.subscribers.add(res);
    writeSseEvent(res, run.startedEvent);
    if (run.lastRepoEvent) writeSseEvent(res, run.lastRepoEvent);
    if (run.lastPresearchEvent) writeSseEvent(res, run.lastPresearchEvent);
    for (const filePath of run.readFiles) {
      if (run.lastProgressEvent?.type !== "tool_activity" || run.lastProgressEvent.filePath !== filePath) {
        writeSseEvent(res, {type: "tool_activity", title: "读取 " + filePath, filePath, filesReadCount: run.filesReadCount});
      }
    }
    if (run.lastProgressEvent) writeSseEvent(res, run.lastProgressEvent);
    // M1: Use res.on("close") rather than req.on("close") to detect actual client disconnect
    res.on("close", () => {
      stopHeartbeat();
      run.subscribers.delete(res);
    });
  };

  const server = http.createServer(async (req, res) => {
    const requestId = crypto.randomBytes(6).toString("hex");
    const receivedAt = Date.now();
    lastActivityAt = receivedAt;
    let pathname = "(invalid)";
    let requestRunId: string | undefined;
    const method = req.method ?? "GET";
    res.once("finish", () => {
      if (pathname === "/api/ping" && res.statusCode === 200) return;
      logger.log("http.request", {
        level: res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info",
        requestId, runId: requestRunId, statusCode: res.statusCode, durationMs: Date.now() - receivedAt,
        meta: { method, pathname },
      });
    });
    const logAttach = (run: RunRecord) => {
      requestRunId = run.runId;
      logger.log("run.attach", { requestId, runId: run.runId, issueKey: run.issueKey, agentId: run.startedEvent.agentId });
    };
    let corsOrigin: string | undefined;
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${activePort}`);
      pathname = url.pathname;

      if (method === "OPTIONS") {
        const check = validateRequestSecurity(
          req,
          { port: activePort, token },
          true,
        );
        if (!check.ok) {
          sendJson(res, check.statusCode ?? 403, { error: check.code, message: check.message });
          return;
        }
        applyCorsHeaders(res, check.corsOrigin);
        res.statusCode = 204;
        res.end();
        return;
      }

      if (method === "GET" && pathname === "/api/ping") {
        const check = validateRequestSecurity(
          req,
          { port: activePort, token },
          true,
        );
        if (!check.ok) {
          sendJson(res, check.statusCode ?? 403, { error: check.code, message: check.message });
          return;
        }
        sendJson(res, 200, { ok: true, version: BRIDGE_VERSION }, check.corsOrigin);
        return;
      }

      const auth = validateRequestSecurity(req, {
        port: activePort,
        token,
        nativeToken: options.nativeToken,
      });
      if (!auth.ok) {
        sendJson(
          res,
          auth.statusCode ?? 401,
          { code: auth.code ?? "unauthorized", message: auth.message },
          auth.corsOrigin,
        );
        return;
      }

      corsOrigin = auth.corsOrigin;
      pruneExpiredRuns();

      if (method === "GET" && pathname === "/api/logs/recent") {
        const entries = logger.getRecent({
          runId: url.searchParams.get("runId") ?? undefined,
          limit: Number(url.searchParams.get("limit") ?? 50),
        });
        sendJson(res, 200, { logPath: getLogPath(), entries }, auth.corsOrigin);
        return;
      }

      if (method === "GET" && pathname === "/api/health") {
        if (!options.config) {
          config = await loadOrCreateConfig();
        }
        const [agents, ghAvailable] = await Promise.all([
          probeAvailableAgents(config),
          isGhAuthenticated(),
        ]);
        const payload: BridgeHealth = {
          ok: true,
          version: BRIDGE_VERSION,
          selectedAgentId: config.selectedAgentId,
          agents,
          agentSessionOptions: config.agentSessionOptions ?? {},
          scanRoots: config.scanRoots,
          repoOverrides: config.repoOverrides,
          configPath: getConfigPath(),
          logPath: getLogPath(),
          ghAvailable,
        };
        sendJson(res, 200, payload, auth.corsOrigin);
        return;
      }

      if (method === "POST" && pathname === "/api/agent/probe") {
        const body = await readJsonBody(req);
        const parsed = AgentProbeRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(res, 400, { code: "bad_request", message: "Invalid probe request" }, auth.corsOrigin);
          return;
        }
        if (!options.config) {
          config = await loadOrCreateConfig();
        }
        const targetAgentId = parsed.data.agentId ?? config.selectedAgentId;
        const spec = getAllAgentSpecs(config).find((s) => s.id === targetAgentId);
        if (!spec) {
          sendJson(
            res,
            400,
            { code: "unknown_agent", message: `Unknown agentId: ${targetAgentId}` },
            auth.corsOrigin,
          );
          return;
        }
        const cached = probeCache.get(spec.id);
        if (cached && !parsed.data.forceRefresh && Date.now() - cached.cachedAt < PROBE_CACHE_TTL_MS) {
          sendJson(res, 200, cached.data, auth.corsOrigin);
          return;
        }
        try {
          const probed = spec.transport === "cli" ? await probeCli(spec) : await acpPool.probeAgentOptions(spec);
          probeCache.set(spec.id, { data: probed, cachedAt: Date.now() });
          sendJson(res, 200, probed, auth.corsOrigin);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          sendJson(res, 502, { code: "probe_failed", message: msg }, auth.corsOrigin);
        }
        return;
      }

      if (method === "PUT" && pathname === "/api/config") {
        const body = await readJsonBody(req);
        const parsed = ConfigUpdateSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            { code: "bad_request", message: "Only selectedAgentId and non-mode agentSessionOptions may be updated via HTTP" },
            auth.corsOrigin,
          );
          return;
        }
        const update = configWrites.then(async () => {
          const disk = options.config ? undefined : await readConfigFile();
          const current = disk?.effective ?? config;
          const specs = getAllAgentSpecs(current);
          const selected = specs.find(s => s.id === parsed.data.selectedAgentId);
          if (!selected) {
            sendJson(
              res,
              400,
              { code: "unknown_agent", message: `Unknown agentId: ${parsed.data.selectedAgentId}` },
              auth.corsOrigin,
            );
            return;
          }
          const cliError = selected.transport === "cli" && cliOptionsError(parsed.data.agentSessionOptions);
          if (cliError) {
            sendJson(res, 400, {code: "forbidden_option", message: cliError}, auth.corsOrigin);
            return;
          }
          const nextAgentSessionOptions = { ...(current.agentSessionOptions ?? {}) };
          if (parsed.data.agentSessionOptions !== undefined) {
            const forbiddenKey = Object.keys(parsed.data.agentSessionOptions).find(
              (k) => k.toLowerCase() === "mode",
            );
            if (forbiddenKey) {
              sendJson(
                res,
                400,
                { code: "forbidden_option", message: "Read-only mode cannot be modified via HTTP" },
                auth.corsOrigin,
              );
              return;
            }
            const cleanOpts: Record<string, string> = {};
            for (const [k, v] of Object.entries(parsed.data.agentSessionOptions)) {
              if (v.trim()) cleanOpts[k] = v.trim();
            }
            if (Object.keys(cleanOpts).length > 0) {
              nextAgentSessionOptions[parsed.data.selectedAgentId] = cleanOpts;
            } else {
              delete nextAgentSessionOptions[parsed.data.selectedAgentId];
            }
          }
          const changes = {
            selectedAgentId: parsed.data.selectedAgentId,
            agentSessionOptions: nextAgentSessionOptions,
          };
          if (disk) await saveConfig({ ...disk.stored, ...changes });
          config = { ...current, ...changes };
          sendJson(
            res,
            200,
            {
              ok: true,
              selectedAgentId: config.selectedAgentId,
              agentSessionOptions: config.agentSessionOptions ?? {},
            },
            auth.corsOrigin,
          );
        });
        configWrites = update.catch(() => {});
        await update;
        return;
      }

      if (method === "POST" && pathname === "/api/issue") {
        const body = await readJsonBody(req);
        const parsed = IssueRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(res, 400, { code: "bad_request", message: "Invalid issue locator" }, auth.corsOrigin);
          return;
        }
        const snapshot = await fetchIssueWithFallback(
          parsed.data.owner,
          parsed.data.repo,
          parsed.data.number,
        );
        sendJson(res, 200, snapshot, auth.corsOrigin);
        return;
      }

      if (method === "POST" && pathname === "/api/repo/resolve") {
        const body = await readJsonBody(req);
        const parsed = RepoResolveRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(res, 400, { code: "bad_request", message: "Invalid repository" }, auth.corsOrigin);
          return;
        }
        if (!options.config) {
          config = await loadOrCreateConfig();
        }
        const resolved = await repoResolver.resolve(parsed.data.owner, parsed.data.repo, config);
        sendJson(res, 200, resolved, auth.corsOrigin);
        return;
      }

      if (method === "POST" && pathname === "/api/repo/clone") {
        const body = await readJsonBody(req);
        const parsed = RepoResolveRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(res, 400, { code: "bad_request", message: "Invalid repository" }, auth.corsOrigin);
          return;
        }
        const slug = `${parsed.data.owner}/${parsed.data.repo}`.toLowerCase();
        if (activeClones.has(slug)) {
          sendJson(
            res,
            409,
            { code: "clone_in_progress", message: `仓库 ${parsed.data.owner}/${parsed.data.repo} 正在克隆中` },
            auth.corsOrigin,
          );
          return;
        }

        const ac = new AbortController();
        activeClones.set(slug, ac);

        applyCorsHeaders(res, auth.corsOrigin);
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");

        // M1: Abort clone ONLY when response socket closes before completion (NOT req.on("close"))
        const stopCloneHeartbeat = startSseHeartbeat(res);
        res.on("close", () => {
          stopCloneHeartbeat();
          if (!res.writableEnded) ac.abort();
        });

        try {
          const result = await doClone({
            owner: parsed.data.owner,
            repo: parsed.data.repo,
            signal: ac.signal,
            onProgress: (line) => {
              lastActivityAt = Date.now();
              if (!res.writableEnded) {
                res.write(`event: progress\ndata: ${JSON.stringify({ line })}\n\n`);
              }
            },
          });
          if (!res.writableEnded) {
            res.write(`event: done\ndata: ${JSON.stringify(result)}\n\n`);
            res.end();
          }
        } catch (err) {
          if (!res.writableEnded) {
            res.write(
              `event: error\ndata: ${JSON.stringify({ message: err instanceof Error ? err.message : String(err) })}\n\n`,
            );
            res.end();
          }
        } finally {
          lastActivityAt = Date.now();
          if (activeClones.get(slug) === ac) {
            activeClones.delete(slug);
          }
        }
        return;
      }

      if (method === "POST" && pathname === "/api/repo/clone/cancel") {
        const body = (await readJsonBody(req)) as { owner?: string; repo?: string };
        if (body.owner && body.repo) {
          const slug = `${body.owner}/${body.repo}`.toLowerCase();
          activeClones.get(slug)?.abort();
        }
        sendJson(res, 200, { ok: true }, auth.corsOrigin);
        return;
      }

      if (method === "GET" && pathname === "/api/runs/latest") {
        const issueKey = url.searchParams.get("issueKey") ?? "";
        const run = latestRunByIssue.get(issueKey.toLowerCase());
        if (!run) {
          sendJson(res, 200, { found: false }, auth.corsOrigin);
          return;
        }
        sendJson(
          res,
          200,
          {
            found: true,
            runId: run.runId,
            status: run.status,
            result: run.latestResult ?? null,
            error: run.latestError ?? null,
            updatedAt: run.updatedAt,
          },
          auth.corsOrigin,
        );
        return;
      }

      // Attach SSE to an existing running run by issueKey (B1)
      if (method === "GET" && pathname === "/api/runs/stream") {
        const issueKey = url.searchParams.get("issueKey") ?? "";
        const existing = latestRunByIssue.get(issueKey.toLowerCase());
        if (!existing || existing.status !== "running") {
          sendJson(res, 404, { code: "not_running", message: "No active run for issueKey" }, auth.corsOrigin);
          return;
        }
        logAttach(existing);
        attachSseSubscriber(existing, res, auth.corsOrigin);
        return;
      }

      if (method === "POST" && pathname === "/api/analyze/cancel") {
        const body = (await readJsonBody(req)) as { runId?: string; issueKey?: string };
        const run = body.runId
          ? runsById.get(body.runId)
          : body.issueKey
            ? latestRunByIssue.get(body.issueKey.toLowerCase())
            : undefined;
        if (run && run.status === "running") {
          requestRunId = run.runId;
          logger.log("run.cancel", { requestId, runId: run.runId, issueKey: run.issueKey });
          run.abortController.abort();
        }
        sendJson(res, 200, { ok: true }, auth.corsOrigin);
        return;
      }

      if (method === "POST" && pathname === "/api/analyze") {
        const body = await readJsonBody(req);
        const parsed = AnalyzeRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(
            res,
            400,
            { code: "bad_request", message: parsed.error.issues.map((i) => i.message).join("; ") },
            auth.corsOrigin,
          );
          return;
        }

        if (!options.config) {
          config = await loadOrCreateConfig();
        }

        const reqData = parsed.data;
        const issue = reqData.issueSnapshot;

        if (issue.key.toLowerCase() !== `${issue.owner}/${issue.repo}#${issue.number}`.toLowerCase()) {
          sendJson(res, 400, {code: "bad_request", message: "Issue key does not match its repository and number"}, auth.corsOrigin);
          return;
        }

        // B1 + H2: Single-flight per issueKey. If this issue already has an active run,
        // attach the new SSE subscriber and replay latest state instead of starting a duplicate run.
        const activeRun = latestRunByIssue.get(issue.key.toLowerCase());
        if (activeRun && activeRun.status === "running") {
          logAttach(activeRun);
          attachSseSubscriber(activeRun, res, auth.corsOrigin);
          return;
        }

        const specs = getAllAgentSpecs(config);
        const agentId = reqData.agentId ?? config.selectedAgentId;
        const spec = specs.find((s) => s.id === agentId);
        if (!spec) {
          sendJson(
            res,
            400,
            { code: "agent_not_found", message: `未找到 Agent 配置：${agentId}` },
            auth.corsOrigin,
          );
          return;
        }

        // Remove superseded finished run from runsById to prevent unbounded memory growth
        if (activeRun) {
          runsById.delete(activeRun.runId);
        }

        const runId = crypto.randomUUID();
        requestRunId = runId;
        const trace = { runId, requestId, issueKey: issue.key, agentId };
        const startedAt = Date.now();
        logger.log("run.start", trace);
        const inStage = async <T>(stage: string, work: () => Promise<T>): Promise<T> => {
          const start = Date.now();
          try {
            return await work();
          } finally {
            logger.log("run.stage", { ...trace, stage, durationMs: Date.now() - start });
          }
        };
        const startedEvent: RunRecord["startedEvent"] = {
          startedAt,
          type: "run_started",
          runId,
          issueKey: issue.key,
          agentId: spec.id,
          agentLabel: spec.label,
        };
        const run: RunRecord = {
          runId,
          issueKey: issue.key,
          status: "running",
          abortController: new AbortController(),
          subscribers: new Set(),
          startedEvent,
          readFiles: [],
          filesReadCount: 0,
          updatedAt: Date.now(),
        };
        runsById.set(runId, run);
        latestRunByIssue.set(issue.key.toLowerCase(), run);

        attachSseSubscriber(run, res, auth.corsOrigin);


        run.task = (async () => {
          const signal = run.abortController.signal;
          let snapshotPath: string | undefined;
          const sensitive = [token, options.nativeToken ?? "", issue.body, ...issue.comments.map(c => c.body),
            reqData.supplement ?? "", ...reqData.previousSupplements];
          const safeMessage = (message: string) => sanitizeLogText(message, sensitive).slice(0, 400);
          try {
            assertNotAborted(signal);

            let repoContext: RepoContext;
            if (reqData.repoModePreference === "issue_only") {
              repoContext = buildIssueOnlyRepoContext(issue.owner, issue.repo);
            } else {
              broadcast(run, {
                type: "status",
                stage: "resolving_repo",
                message: `正在定位仓库 ${issue.owner}/${issue.repo}...`,
              });

              const resolved = await inStage("resolving_repo", () => repoResolver.resolve(issue.owner, issue.repo, config));
              assertNotAborted(signal);

              if (resolved.status === "local_hit") {
                const chosenCandidate =
                  (reqData.selectedLocalPath &&
                    resolved.candidates.find((c) => c.path === reqData.selectedLocalPath)) ||
                  resolved.candidates[0];
                if (!chosenCandidate) {
                  throw new AnalysisError("repo_not_found", "未找到可用的本地仓库路径");
                }
                broadcast(run, {
                  type: "status",
                  stage: "preparing_snapshot",
                  message: "正在创建只读隔离代码快照...",
                });
                repoContext = await inStage("preparing_snapshot", () => prepareIsolatedSnapshot({
                  owner: issue.owner,
                  repo: issue.repo,
                  issueNumber: issue.number,
                  activeSnapshotPaths,
                  sourcePath: chosenCandidate.path,
                  mode: "local_snapshot",
                  remoteName: chosenCandidate.remoteName,
                }));
              } else if (resolved.status === "cached_clone" && resolved.cachedPath) {
                broadcast(run, {
                  type: "status",
                  stage: "preparing_snapshot",
                  message: "正在同步缓存仓库并创建只读快照...",
                });
                repoContext = await inStage("preparing_snapshot", () => prepareIsolatedSnapshot({
                  owner: issue.owner,
                  repo: issue.repo,
                  issueNumber: issue.number,
                  activeSnapshotPaths,
                  sourcePath: resolved.cachedPath!,
                  mode: "cached_clone",
                }));
              } else {
                throw new AnalysisError(
                  "repo_not_found",
                  `本机未找到 ${issue.owner}/${issue.repo}`,
                  resolved.repoSizeKb
                    ? `远程仓库约 ${(resolved.repoSizeKb / 1024).toFixed(1)} MB，可一键浅克隆或使用仅 Issue 模式。`
                    : "可一键浅克隆到缓存目录，或直接以仅 Issue 模式分析。",
                );
              }
            }

            if (repoContext.mode !== "issue_only") snapshotPath = repoContext.snapshotPath;
            assertNotAborted(signal);
            broadcast(run, { type: "repo_resolved", repoContext });

            let presearch = null;
            if (repoContext.mode !== "issue_only" && repoContext.snapshotPath) {
              broadcast(run, {
                type: "status",
                stage: "presearching",
                message: "正在快速预检索候选代码文件...",
              });
              const cliSupplements = spec.transport === "cli"
                ? [reqData.supplement ?? "", ...reqData.previousSupplements.slice().reverse()]
                : undefined;
              presearch = await inStage("presearching", () => runPresearch(repoContext.snapshotPath!, issue, cliSupplements));
              assertNotAborted(signal);
              broadcast(run, {
                type: "presearch",
                candidates: presearch.candidates,
                terms: presearch.terms,
              });
            }

            const promptText = buildAnalysisPrompt({
              issue,
              repoContext,
              presearch,
              presearchOnly: spec.transport === "cli",
              previousSupplements: reqData.previousSupplements,
              previousResult: reqData.previousResult,
              newSupplement: reqData.supplement,
            });

            assertNotAborted(signal);
            broadcast(run, {
              type: "status",
              stage: "starting_agent",
              message: spec.transport === "cli" ? `正在启动 ${spec.label}...` : `正在连接 ${spec.label} 并校验只读模式...`,
            });

            const timeoutMs = reqData.supplement
              ? config.followUpTimeoutMs
              : config.initialTimeoutMs;

            const runPrompt = spec.transport === "cli" ? runCliAnalysis : acpPool.runAnalysisPrompt.bind(acpPool);
            sensitive.unshift(promptText);
            const output = await inStage("analyzing", () => runPrompt({
              spec,
              issueKey: issue.key,
              snapshotPath: repoContext.snapshotPath!,
              promptText,
              diagnosticRedactions: sensitive,
              timeoutMs,
              sessionOptions: config.agentSessionOptions?.[spec.id],
              signal,
              checkSnapshotAfterPrompt: async () => {
                if (repoContext.mode === "issue_only" || !repoContext.snapshotPath) return null;
                const check = await verifySnapshotClean(repoContext.snapshotPath);
                if (check.clean) return null;
                await discardSnapshot(repoContext.snapshotPath);
                return `隔离快照检测到未预期改动（${check.dirtyFiles.slice(0, 3).join("，")}），已丢弃该快照，请勿直接信任本次输出。`;
              },
              callbacks: {
                onDiagnostic: (event, data) => logger.log(event, { ...trace, ...data }),
                onSessionReady: (mode) => {
                  const modeHint = mode ? `（只读模式：${mode}）` : "";
                  broadcast(run, {
                    type: "status",
                    stage: "analyzing",
                    message:
                      repoContext.mode === "issue_only"
                        ? `正在分析 Issue 内容${modeHint}...`
                        : `Agent 正在只读查阅代码${modeHint}...`,
                  });
                },
                onPhaseChange: (message) => {
                  broadcast(run, {
                    type: "status",
                    stage: "analyzing",
                    message,
                  });
                },
                onToolActivity: (activity) => {
                  broadcast(run, {
                    type: "tool_activity",
                    ...activity,
                  });
                },
                onRepairing: () => {
                  broadcast(run, {
                    type: "status",
                    stage: "repairing",
                    message: "输出格式校验未通过，正在自动修复 1 次...",
                  });
                },
              },
            }));

            assertNotAborted(signal);
            broadcast(run, {
              type: "status",
              stage: "verifying",
              message: "正在校验快照洁净度与代码引用行号...",
            });

            const warnings: string[] = [...output.securityWarnings];
            const diffNormalized = normalizeAndVerifyDiff(
              reqData.previousResult,
              output.result,
              reqData.supplement,
            );
            const verified = await inStage("verifying", () => verifyAndEnrichResult(
              diffNormalized,
              repoContext,
              output.observedFiles,
            ));
            assertNotAborted(signal);
            if (warnings.length > 0) {
              verified.untrustedWarning = warnings.join(" ");
            }

            const elapsedMs = Date.now() - startedAt;
            const refs = verified.steps.flatMap(step => step.codeRefs);
            const verifiedRefs = refs.filter(ref => ref.verified).length;
            logger.log("run.complete", { ...trace, durationMs: elapsedMs, meta: {
              elapsedMs, stepCount: verified.steps.length, verifiedRefs, unverifiedRefs: refs.length - verifiedRefs,
              mode: repoContext.mode,
            } });
            run.status = "completed";
            run.updatedAt = Date.now();
            run.latestResult = {
              runId,
              issueSnapshot: issue,
              result: verified,
              repoContext,
              acpSessionId: output.acpSessionId,
              agentId: spec.id,
              elapsedMs,
              supplement: reqData.supplement,
            };

            broadcast(run, {
              type: "result",
              runId,
              result: verified,
              repoContext,
              acpSessionId: output.acpSessionId,
              agentId: spec.id,
              elapsedMs,
              supplement: reqData.supplement,
            });
          } catch (err) {
            const bridgeErr =
              err instanceof AnalysisError
                ? err
                : new AnalysisError(
                    "internal_error",
                    err instanceof Error ? err.message : String(err),
                  );
            run.status = "error";
            run.updatedAt = Date.now();
            run.latestError = {
              code: bridgeErr.code,
              message: safeMessage(bridgeErr.message),
              hint: bridgeErr.hint && safeMessage(bridgeErr.hint),
            };
            logger.log("run.error", {
              ...trace, level: "error", durationMs: run.updatedAt - startedAt,
              errorCode: bridgeErr.code, message: run.latestError.message,
            });
            broadcast(run, { type: "error", runId, ...run.latestError });
          } finally {
            for (const sub of Array.from(run.subscribers)) {
              if (!sub.writableEnded && !sub.destroyed) {
                sub.end();
              }
            }
            run.subscribers.clear();
            if (snapshotPath) {
              activeSnapshotPaths.delete(snapshotPath);
              void pruneSnapshots(activeSnapshotPaths).catch(() => {});
            }
          }
        })();
        return;
      }

      sendJson(res, 404, { code: "not_found", message: `Unknown route: ${method} ${pathname}` }, auth.corsOrigin);
    } catch (err) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { res.end(); return; }
      const badUrl = err instanceof TypeError && (err as NodeJS.ErrnoException).code === "ERR_INVALID_URL";
      sendJson(res, badUrl ? 400 : 500, {
        code: badUrl ? "bad_request" : "internal_error",
        message: err instanceof Error ? err.message : String(err),
      }, corsOrigin);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(activePort, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      if (typeof addr === "object" && addr) {
        activePort = addr.port;
      }
      resolve();
    });
  });

  const { idleExitMs, onIdle } = options;
  let idleTimer: NodeJS.Timeout | undefined;
  if (idleExitMs !== undefined && Number.isFinite(idleExitMs) && idleExitMs > 0 && onIdle) {
    idleTimer = setInterval(() => {
      if (Date.now() - lastActivityAt < idleExitMs || activeClones.size > 0) return;
      for (const run of runsById.values()) {
        if (run.status === "running" || run.subscribers.size > 0) return;
      }
      clearInterval(idleTimer);
      onIdle();
    }, Math.min(idleExitMs, 30_000)).unref();
  }

  return {
    server,
    port: activePort,
    token,
    config,
    close: async () => {
      clearInterval(idleTimer);
      acpPool.disposeAll();
      for (const ac of activeClones.values()) ac.abort();
      for (const run of runsById.values()) {
        if (run.status === "running") run.abortController.abort();
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.allSettled(Array.from(runsById.values(), run => run.task));
      await logger.flush();
    },
  };
}
