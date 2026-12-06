import type { AnalyzeSseEvent, IssueSnapshot } from "@issue-advisor/shared";
import { attachRunStream, fetchLatestRun } from "./bridge-api.js";

type EventHandler = (event: AnalyzeSseEvent, snapshot?: IssueSnapshot) => void;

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
    options.onEvent(event, snapshot);
  };
  const attach = () => attachRunStream(bridgeUrl, token, issueKey, handle, signal);
  if (options.start) {
    await options.start(handle);
  } else {
    // The run may finish between the status lookup and the stream request.
    await attach().catch(() => {});
  }
  if (terminal || signal.aborted) return;

  const latest = await fetchLatestRun(bridgeUrl, token, issueKey).catch(() => null);
  if (signal.aborted) return;
  if (latest?.found && (!runId || latest.runId === runId)) {
    if (latest.status === "completed" && latest.result) {
      handle({ type: "result", ...latest.result }, latest.result.issueSnapshot);
      return;
    }
    if (latest.status === "error" && latest.error) {
      handle({ type: "error", ...latest.error });
      return;
    }
    if (latest.status === "running" && options.start) {
      await attach().catch(() => {});
      if (terminal || signal.aborted) return;
    }
  }
  throw new Error("分析连接已中断，请重新连接或重试分析。");
}
