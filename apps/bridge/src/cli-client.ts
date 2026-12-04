import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdir } from "node:fs/promises";
import { parseAnalysisResult, type AgentProbeResponse } from "@issue-advisor/shared";
import { AnalysisError, type RunPromptParams, type RunPromptOutput } from "./analysis-runner.js";
import { getEmptyCwdDir, type AgentRuntimeSpec } from "./config.js";

const execFileAsync = promisify(execFile);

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
      if (result.code === 1 && result.stderr?.trim().split(/\r?\n/).at(-1) === "No prompt provided via stdin.") return ready;
    }
  } else {
    try {
      const { stdout } = await execFileAsync(spec.command, ["--help"], { cwd, timeout: 5000 });
      if (spec.args.filter(arg => arg.startsWith("--")).every(flag => stdout.includes(flag))) return ready;
    } catch {
      // Missing executables and incompatible versions share the same recovery.
    }
  }
  throw new Error(`无法确认 ${spec.label} 支持受限运行。请安装或更新 ${spec.command} 后重新检测。`);
}

export async function runCliAnalysis(params: RunPromptParams): Promise<RunPromptOutput> {
  const { spec, signal } = params;
  const cwd = getEmptyCwdDir();
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  if (signal?.aborted) throw new AnalysisError("analysis_cancelled", "分析已取消");
  params.callbacks?.onPhaseChange?.("CLI 正在分析 Bridge 提供的上下文…");

  let warning: string | null = null;
  let stdout: string;
  try {
    stdout = await new Promise<string>((resolve, reject) => {
      // npm-distributed CLIs may wrap a native process. Stop the entire POSIX process group.
      const grouped = process.platform !== "win32";
      const child = spawn(spec.command, spec.args, { cwd, detached: grouped, shell: false });
      let failure: AnalysisError | undefined;
      const stop = (reason: AnalysisError) => {
        if (failure) return;
        failure = reason;
        if (!child.pid) return;
        try {
          if (grouped) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error);
        }
      };
      const cancel = () => stop(new AnalysisError("analysis_cancelled", "分析已取消"));
      const timeout = setTimeout(() => stop(new AnalysisError("analysis_timeout", "CLI 分析超时，请重试。")), params.timeoutMs);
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
      child.once("error", (error: NodeJS.ErrnoException) => {
        failure ??= error.code === "ENOENT"
          ? new AnalysisError("agent_not_found", `未找到 ${spec.command}，请在设置中安装并重新检测。`)
          : new AnalysisError("internal_error", `无法启动 ${spec.label}。`);
      });
      child.once("close", code => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", cancel);
        if (failure) return reject(failure);
        const output = Buffer.concat(out).toString("utf8");
        if (code === 0) return resolve(output);
        // Codex echoes the input prompt to stderr. Issue text must not classify provider failures.
        const diagnostic = (Buffer.concat(diagnostics).toString("utf8") + output).replaceAll(params.promptText, "");
        if (/quota|usage limit|rate.limit|insufficient.credit|billing|429/i.test(diagnostic)) {
          return reject(new AnalysisError("agent_auth_required", `${spec.label} 额度或速率受限。`, "请检查账户额度，或在设置中切换 Agent。"));
        }
        if (/unauthorized|authenticat|not logged in|login|api key|401/i.test(diagnostic)) {
          const login = spec.presetId === "codex-cli" ? "codex login" : "claude auth login";
          return reject(new AnalysisError("agent_auth_required", `${spec.label} 登录不可用。`, `请在终端运行 ${login}，然后重试。`));
        }
        reject(new AnalysisError("internal_error", `${spec.label} 执行失败。请检查终端中的 ${spec.command}，并在设置中重新检测。`));
      });
      child.stdin.on("error", () => {});
      child.stdin?.end(params.promptText);
    });
  } finally {
    warning = await params.checkSnapshotAfterPrompt();
  }

  const parsed = parseAnalysisResult(stdout);
  if (!parsed.ok) {
    if (warning) throw new AnalysisError("snapshot_dirty", warning);
    throw new AnalysisError("json_repair_failed", "CLI 返回的分析格式无效，请重新分析。");
  }
  return { result: parsed.data, acpSessionId: null, observedFiles: [], securityWarnings: warning ? [warning] : [] };
}
