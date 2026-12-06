import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdir } from "node:fs/promises";
import { buildRepairPrompt, isCliModelId, parseAnalysisResult, type AgentProbeResponse } from "@issue-advisor/shared";
import { sanitizeLogText } from "./logger.js";
import { AnalysisError, type RunPromptParams, type RunPromptOutput } from "./analysis-runner.js";
import { getEmptyCwdDir, type AgentRuntimeSpec } from "./config.js";

const execFileAsync = promisify(execFile);

export function cliOptionsError(options: Record<string, string> = {}): string | undefined {
  if (Object.keys(options).some(key => key !== "model")) return "CLI 直连仅支持设置模型。";
  const model = options.model?.trim();
  if (model && !isCliModelId(model)) return "模型 ID 格式无效，请在分析设置中选择模型或「CLI 默认」。";
}

async function bundledCodexModels(command: string, cwd: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(command, ["debug", "models", "--bundled"], {
      cwd, timeout: 3000, maxBuffer: 4 * 1024 * 1024,
    });
    const catalog = JSON.parse(stdout);
    return catalog.models.filter((model: { slug?: string; visibility?: string }) =>
      model?.visibility === "list" && typeof model.slug === "string" && isCliModelId(model.slug)
    ).map((model: { slug: string }) => model.slug);
  } catch {
    // Older CLIs can accept --model without exposing a local catalog.
    return [];
  }
}

export async function probeCli(spec: AgentRuntimeSpec): Promise<AgentProbeResponse> {
  const cwd = getEmptyCwdDir();
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const ready = { agentId: spec.id, options: [], readOnlyModes: [] };
  if (spec.presetId === "codex-cli") {
    // Empty stdin exercises Codex's real config and feature validation, then exits before a model turn.
    const probe = execFileAsync(spec.command, spec.args, { cwd, timeout: 5000, killSignal: "SIGKILL" });
    probe.child.stdin?.on("error", () => {});
    probe.child.stdin?.end();
    try {
      await probe;
    } catch (error) {
      const result = error as { code?: number; stderr?: string };
      if (result.code === 1 && result.stderr?.trim().split(/\r?\n/).at(-1) === "No prompt provided via stdin.") {
        return { ...ready, cliModelSuggestions: await bundledCodexModels(spec.command, cwd) };
      }
    }
  } else {
    try {
      const { stdout } = await execFileAsync(spec.command, ["--help"], { cwd, timeout: 5000 });
      if (spec.args.filter(arg => arg.startsWith("--")).every(flag => stdout.includes(flag))) {
        return stdout.includes("--model") ? { ...ready, cliModelSuggestions: ["sonnet", "opus", "haiku"] } : ready;
      }
    } catch {
      // Missing executables and incompatible versions share the same recovery.
    }
  }
  throw new Error(`无法确认 ${spec.label} 支持受限运行。请安装或更新 ${spec.command} 后重新检测。`);
}

async function runCliTurn(params: RunPromptParams): Promise<ReturnType<typeof parseAnalysisResult>> {
  const { spec, signal } = params;
  const cwd = getEmptyCwdDir();
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  if (signal?.aborted) throw new AnalysisError("analysis_cancelled", "分析已取消");
  const invalidOptions = cliOptionsError(params.sessionOptions);
  if (invalidOptions) throw new AnalysisError("internal_error", invalidOptions);
  const model = params.sessionOptions?.model?.trim();
  const args = [...spec.args];
  if (model) {
    const index = args.at(-1) === "-" ? args.length - 1 : args.length;
    args.splice(index, 0, "--model", model);
  }
  params.callbacks?.onPhaseChange?.("CLI 正在分析 Bridge 提供的上下文…");

  const deadline = Date.now() + params.timeoutMs;
  const invoke = (prompt: string, repair: boolean) => new Promise<string>((resolve, reject) => {
    const startedAt = Date.now();
    const report = (exitCode: number | null, stderrTail?: string, errorCode?: string) => {
      params.callbacks?.onDiagnostic?.("cli.turn", {
        level: exitCode === 0 && !errorCode ? "info" : "warn", stage: "analyzing",
        durationMs: Date.now() - startedAt, errorCode,
        meta: { exitCode, repair, ...(stderrTail ? { stderrTail } : {}) },
      });
    };
    // npm-distributed CLIs may wrap a native process. Stop the entire POSIX process group.
    const grouped = process.platform !== "win32";
    if (signal?.aborted) {
      reject(new AnalysisError("analysis_cancelled", "分析已取消"));
      return;
    }
    const child = spawn(spec.command, args, { cwd, detached: grouped, shell: false, env: { ...process.env, ...spec.env } });
    let settled = false;
    let failure: AnalysisError | undefined;
    const stop = (reason: AnalysisError) => {
      if (failure) return;
      failure = reason;
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH" && finish()) reject(error);
      }
    };
    const cancel = () => stop(new AnalysisError("analysis_cancelled", "分析已取消"));
    const timeout = setTimeout(() => stop(new AnalysisError("analysis_timeout", "CLI 分析超时，请重试。")), Math.max(1, deadline - Date.now()));
    timeout.unref();
    signal?.addEventListener("abort", cancel, { once: true });
    const out: Buffer[] = [];
    const diagnostics: Buffer[] = [];
    let bytes = 0;
    const collect = (chunks: Buffer[], chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) {
        stop(new AnalysisError("internal_error", "CLI 输出超过大小限制，请缩小本轮分析范围。"));
      } else chunks.push(chunk);
    };
    child.stdout.on("data", chunk => collect(out, chunk));
    child.stderr.on("data", chunk => collect(diagnostics, chunk));
    const finish = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
      return true;
    };
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (!finish()) return;
      report(null, undefined, failure?.code ?? error.code);
      reject(failure ?? (error.code === "ENOENT"
        ? new AnalysisError("agent_not_found", `未找到 ${spec.command}，请在设置中安装并重新检测。`)
        : new AnalysisError("internal_error", `无法启动 ${spec.label}。`)));
    });
    child.once("close", code => {
      if (!finish()) return;
      const stderr = Buffer.concat(diagnostics).toString("utf8").replaceAll(prompt, "");
      // Never include stdout (model output) or the echoed stdin in a diagnostic.
      const stderrTail = code !== 0 || failure
        ? sanitizeLogText(stderr, [prompt, ...(params.diagnosticRedactions ?? [params.promptText])]).trim().slice(-400)
        : undefined;
      report(code, stderrTail, failure?.code);
      if (failure) return reject(failure);
      const output = Buffer.concat(out).toString("utf8");
      if (code === 0) return resolve(output);
      // Codex echoes the input prompt to stderr. Issue text must not classify provider failures.
      const diagnostic = stderr + output.replaceAll(prompt, "");
      if (/quota|usage limit|rate.limit|insufficient.credit|billing|429/i.test(diagnostic)) {
        return reject(new AnalysisError("agent_auth_required", `${spec.label} 额度或速率受限。`, "请检查账户额度，或在设置中切换 Agent。"));
      }
      if (/unauthorized|authenticat|not logged in|login|api key|401/i.test(diagnostic)) {
        const login = spec.presetId === "codex-cli" ? "codex login" : "claude auth login";
        return reject(new AnalysisError("agent_auth_required", `${spec.label} 登录不可用。`, `请在终端运行 ${login}，然后重试。`));
      }
      if (model && /model_not_found|unknown model|invalid model|(?:unknown|unexpected|unrecognized) (?:argument|option)[^\n]*--model|model[^\n]*(?:not (?:found|supported|available)|unavailable|does not exist)/i.test(diagnostic)) {
        return reject(new AnalysisError("agent_model_unavailable", `当前 CLI 账户无法使用模型 ${model}。`, "请在分析设置中选择其他模型，或选择「CLI 默认」。"));
      }
      reject(new AnalysisError("internal_error", `${spec.label} 执行失败。请检查终端中的 ${spec.command}，并在设置中重新检测。`));
    });
    child.stdin.on("error", () => {});
    child.stdin?.end(prompt);
  });

  const stdout = await invoke(params.promptText, false);
  const parsed = parseAnalysisResult(stdout);
  if (parsed.ok || deadline - Date.now() < 1500) return parsed;
  if (signal?.aborted) throw new AnalysisError("analysis_cancelled", "分析已取消");

  params.callbacks?.onRepairing?.(parsed.error);
  const prompt = buildRepairPrompt(parsed.error.slice(0, 2000)) + "\n待修复的输出：\n" + stdout.slice(-6000);
  return parseAnalysisResult(await invoke(prompt, true));
}

export async function runCliAnalysis(params: RunPromptParams): Promise<RunPromptOutput> {
  let parsed: ReturnType<typeof parseAnalysisResult>;
  let interrupted = false;
  let warning: string | null = null;
  try {
    parsed = await runCliTurn(params);
  } catch (error) {
    interrupted = error instanceof AnalysisError && ["analysis_cancelled", "analysis_timeout"].includes(error.code);
    throw error;
  } finally {
    try {
      warning = await params.checkSnapshotAfterPrompt();
    } catch (error) {
      if (!interrupted) throw error;
    }
  }

  if (!parsed.ok) {
    if (warning) throw new AnalysisError("snapshot_dirty", warning);
    throw new AnalysisError("json_repair_failed", "CLI 返回的分析格式无效，请重新分析。");
  }
  return { result: parsed.data, acpSessionId: null, observedFiles: [], securityWarnings: warning ? [warning] : [] };
}
