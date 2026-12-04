import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir } from "node:fs/promises";
import { parseAnalysisResult, type AgentProbeResponse } from "@issue-advisor/shared";
import { AnalysisError, type RunPromptParams, type RunPromptOutput } from "./analysis-runner.js";
import { getEmptyCwdDir, type AgentRuntimeSpec } from "./config.js";

const execFileAsync = promisify(execFile);

export async function probeCli(spec: AgentRuntimeSpec): Promise<AgentProbeResponse> {
  const cwd = getEmptyCwdDir();
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  try {
    const { stdout } = await execFileAsync(spec.command, ["--help"], { cwd, timeout: 5000 });
    if (spec.args.filter(arg => arg.startsWith("--")).every(flag => stdout.includes(flag))) {
      return { agentId: spec.id, options: [], readOnlyModes: [] };
    }
  } catch {
    // Missing executables and incompatible versions share the same recovery.
  }
  throw new Error("无法确认 CLI 支持受限运行。请安装或更新 Claude Code 后重新检测。");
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
      const child = execFile(spec.command, spec.args, {
        cwd, timeout: params.timeoutMs, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024,
      }, (error, out, stderr) => {
        signal?.removeEventListener("abort", cancel);
        if (signal?.aborted) return reject(new AnalysisError("analysis_cancelled", "分析已取消"));
        if (!error) return resolve(out);
        if (error.code === "ENOENT") return reject(new AnalysisError("agent_not_found", "未找到 Claude Code，请在设置中安装并重新检测。"));
        if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return reject(new AnalysisError("internal_error", "CLI 输出超过大小限制，请缩小本轮分析范围。"));
        if (error.killed) return reject(new AnalysisError("analysis_timeout", "CLI 分析超时，请重试。"));
        if (/quota|usage limit|rate.limit|insufficient.credit|billing|429/i.test(stderr + out)) {
          return reject(new AnalysisError("agent_auth_required", "Claude Code 额度或速率受限。", "请检查账户额度，或在设置中切换 Agent。"));
        }
        if (/unauthorized|authenticat|not logged in|login|api key|401/i.test(stderr + out)) {
          return reject(new AnalysisError("agent_auth_required", "Claude Code 登录不可用。", "请在终端运行 claude auth status。登录过期时运行 claude auth login，然后重试。"));
        }
        reject(new AnalysisError("internal_error", "Claude Code 执行失败。请检查终端中的 claude 是否可用，并在设置中重新检测。"));
      });
      const cancel = () => { child.kill("SIGKILL"); };
      signal?.addEventListener("abort", cancel, { once: true });
      // A CLI that exits before consuming stdin reports its failure via the exit callback.
      child.stdin?.on("error", () => {});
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
