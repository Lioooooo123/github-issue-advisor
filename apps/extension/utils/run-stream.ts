import type { AnalyzeSseEvent, IssueSnapshot } from "@issue-advisor/shared";
import { attachRunStream, BridgeHttpError, fetchLatestRun, pingBridge } from "./bridge-api.js";

export class BridgeStreamError extends Error {
  constructor(readonly code: "bridge_unreachable" | "internal_error", message: string, readonly runId?: string) {
    super(message);
    this.name = "BridgeStreamError";
  }
}

type EventHandler = (event: AnalyzeSseEvent, snapshot?: IssueSnapshot) => void;

function ignoreRecoveryFailure(error: unknown) {
  if (error instanceof BridgeHttpError && [401, 403].includes(error.status)) throw error;
  return null;
}

export async function watchRunStream(options: {
  bridgeUrl: string;
  token: string;
  issueKey: string;
  runId?: string;
  signal: AbortSignal;
  onEvent: EventHandler;
  start?: (handle: EventHandler) => Promise<void>;
}): Promise<void> {
  const { bridgeUrl, token, issueKey, signal } = options;
  let terminal = false;
  let runId = options.runId;
  const handle: EventHandler = (event, snapshot) => {
    if (terminal || signal.aborted) return;
    if (event.type === "run_started") runId = event.runId;
    terminal = event.type === "result" || event.type === "error";
    if (event.type === "error" && !event.runId && runId) event = { ...event, runId };
    options.onEvent(event, snapshot);
  };
  const attach = () => attachRunStream(bridgeUrl, token, issueKey, handle, signal);
  if (options.start) {
    try {
      await options.start(handle);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof BridgeHttpError) throw error;
      // A reset after response headers can reject reader.read() instead of producing EOF.
    }
  } else {
    // The run may finish between the status lookup and the stream request.
    await attach().catch(ignoreRecoveryFailure);
  }
  if (terminal || signal.aborted) return;

  const latest = await fetchLatestRun(bridgeUrl, token, issueKey).catch(ignoreRecoveryFailure);
  if (signal.aborted) return;
  if (latest?.found && (!runId || latest.runId === runId)) {
    runId = latest.runId ?? runId;
    if (latest.status === "completed" && latest.result) {
      handle({ type: "result", ...latest.result }, latest.result.issueSnapshot);
      return;
    }
    if (latest.status === "error" && latest.error) {
      handle({ type: "error", ...latest.error, runId });
      return;
    }
    if (latest.status === "running" && options.start) {
      await attach().catch(ignoreRecoveryFailure);
      if (terminal || signal.aborted) return;
    }
  }
  const alive = await pingBridge(bridgeUrl);
  if (signal.aborted) return;
  if (!alive) {
    throw new BridgeStreamError("bridge_unreachable", "与本地 Bridge 的连接已断开，请确认 Bridge 仍在运行后重试。", runId);
  }
  throw new BridgeStreamError("internal_error", "分析连接已中断，请重新连接或重试分析。", runId);
}
