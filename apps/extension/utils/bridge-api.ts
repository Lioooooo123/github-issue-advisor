import type {
  AgentProbeResponse,
  AnalysisResult,
  AnalyzeRequest,
  AnalyzeSseEvent,
  BridgeHealth,
  IssueSnapshot,
  RepoContext,
  RepoResolveResponse,
} from "@issue-advisor/shared";

export class BridgeHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BridgeHttpError";
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  const url = baseUrl.replace(/\/+$/, "");
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(url)) {
    throw new Error("Bridge 地址必须为 http://127.0.0.1:<端口>");
  }
  return url;
}

function authHeaders(token: string, json = true): Record<string, string> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (json) headers["Content-Type"] = "application/json";
  return headers;
}

async function readError(resp: Response): Promise<BridgeHttpError> {
  try {
    const data = (await resp.json()) as { code?: string; message?: string; error?: string };
    return new BridgeHttpError(
      resp.status,
      data.code ?? data.error ?? `http_${resp.status}`,
      data.message ?? `HTTP ${resp.status}`,
    );
  } catch {
    return new BridgeHttpError(resp.status, `http_${resp.status}`, `HTTP ${resp.status}`);
  }
}

export async function pingBridge(baseUrl: string): Promise<boolean> {
  try {
    const resp = await fetch(`${normalizeBaseUrl(baseUrl)}/api/ping`, {
      signal: AbortSignal.timeout(3000),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export async function fetchBridgeHealth(baseUrl: string, token: string): Promise<BridgeHealth> {
  const resp = await fetch(`${normalizeBaseUrl(baseUrl)}/api/health`, {
    headers: authHeaders(token, false),
    signal: AbortSignal.timeout(5000),
  });
  if (!resp.ok) throw await readError(resp);
  return (await resp.json()) as BridgeHealth;
}

export async function updateSelectedAgent(
  baseUrl: string,
  token: string,
  selectedAgentId: string,
  agentSessionOptions?: Record<string, string>,
): Promise<void> {
  const payload: {
    selectedAgentId: string;
    agentSessionOptions?: Record<string, string>;
  } = { selectedAgentId };
  if (agentSessionOptions !== undefined) {
    payload.agentSessionOptions = agentSessionOptions;
  }
  const resp = await fetch(`${normalizeBaseUrl(baseUrl)}/api/config`, {
    signal: AbortSignal.timeout(10000),
    method: "PUT",
    headers: authHeaders(token, true),
    body: JSON.stringify(payload),
  });
  if (!resp.ok) throw await readError(resp);
}

export async function probeAgentOptions(
  baseUrl: string,
  token: string,
  agentId: string,
  forceRefresh = false,
): Promise<AgentProbeResponse> {
  const resp = await fetch(`${normalizeBaseUrl(baseUrl)}/api/agent/probe`, {
    method: "POST",
    headers: authHeaders(token, true),
    body: JSON.stringify({ agentId, forceRefresh }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!resp.ok) throw await readError(resp);
  return (await resp.json()) as AgentProbeResponse;
}

export async function fetchIssueFromBridge(
  baseUrl: string,
  token: string,
  locator: { owner: string; repo: string; number: number },
): Promise<IssueSnapshot> {
  const resp = await fetch(`${normalizeBaseUrl(baseUrl)}/api/issue`, {
    signal: AbortSignal.timeout(20000),
    method: "POST",
    headers: authHeaders(token, true),
    body: JSON.stringify(locator),
  });
  if (!resp.ok) throw await readError(resp);
  return (await resp.json()) as IssueSnapshot;
}

export async function resolveRepo(
  baseUrl: string,
  token: string,
  locator: { owner: string; repo: string },
): Promise<RepoResolveResponse> {
  const resp = await fetch(`${normalizeBaseUrl(baseUrl)}/api/repo/resolve`, {
    signal: AbortSignal.timeout(15000),
    method: "POST",
    headers: authHeaders(token, true),
    body: JSON.stringify(locator),
  });
  if (!resp.ok) throw await readError(resp);
  return (await resp.json()) as RepoResolveResponse;
}

async function consumeSseStream(
  resp: Response,
  onRawEvent: (eventName: string, data: unknown) => void,
): Promise<void> {
  if (!resp.body) throw new Error("Empty SSE stream body");
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const processBlock = (block: string) => {
    const trimmed = block.trim();
    if (!trimmed) return;
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) return;
    const raw = dataLines.join("\n");
    try {
      onRawEvent(eventName, JSON.parse(raw));
    } catch {
      // ignore malformed chunk
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let delimiter: RegExpExecArray | null;
      while ((delimiter = /\r?\n\r?\n/.exec(buffer))) {
        processBlock(buffer.slice(0, delimiter.index));
        buffer = buffer.slice(delimiter.index + delimiter[0].length);
      }
    }
    processBlock(buffer + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

export async function cloneRepoStream(
  baseUrl: string,
  token: string,
  locator: { owner: string; repo: string },
  onProgress: (line: string) => void,
  signal?: AbortSignal,
): Promise<{ cachedPath: string; branch?: string }> {
  const resp = await fetch(`${normalizeBaseUrl(baseUrl)}/api/repo/clone`, {
    method: "POST",
    headers: authHeaders(token, true),
    body: JSON.stringify(locator),
    signal,
  });
  if (!resp.ok) throw await readError(resp);

  let doneResult: { cachedPath: string; branch?: string } | null = null;
  let errorMessage: string | null = null;

  await consumeSseStream(resp, (eventName, data) => {
    const obj = data as Record<string, unknown>;
    if (eventName === "progress" && typeof obj.line === "string") {
      onProgress(obj.line);
    } else if (eventName === "done") {
      doneResult = obj as { cachedPath: string; branch?: string };
    } else if (eventName === "error" && typeof obj.message === "string") {
      errorMessage = obj.message;
    }
  });

  if (errorMessage) throw new Error(errorMessage);
  if (!doneResult) throw new Error("Clone stream ended unexpectedly");
  return doneResult;
}

export async function cancelRepoClone(
  baseUrl: string,
  token: string,
  locator: { owner: string; repo: string },
): Promise<void> {
  await fetch(`${normalizeBaseUrl(baseUrl)}/api/repo/clone/cancel`, {
    signal: AbortSignal.timeout(5000),
    method: "POST",
    headers: authHeaders(token, true),
    body: JSON.stringify(locator),
  }).catch(() => {});
}

export async function analyzeIssueStream(
  baseUrl: string,
  token: string,
  request: AnalyzeRequest,
  onEvent: (event: AnalyzeSseEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const resp = await fetch(`${normalizeBaseUrl(baseUrl)}/api/analyze`, {
    method: "POST",
    headers: authHeaders(token, true),
    body: JSON.stringify(request),
    signal,
  });
  if (!resp.ok) throw await readError(resp);

  await consumeSseStream(resp, (_eventName, data) => {
    onEvent(data as AnalyzeSseEvent);
  });
}

export async function attachRunStream(
  baseUrl: string,
  token: string,
  issueKey: string,
  onEvent: (event: AnalyzeSseEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const resp = await fetch(
    `${normalizeBaseUrl(baseUrl)}/api/runs/stream?issueKey=${encodeURIComponent(issueKey)}`,
    {
      headers: authHeaders(token, false),
      signal,
    },
  );
  if (!resp.ok) throw await readError(resp);

  await consumeSseStream(resp, (_eventName, data) => {
    onEvent(data as AnalyzeSseEvent);
  });
}

export async function cancelAnalysis(
  baseUrl: string,
  token: string,
  params: { runId?: string; issueKey?: string },
): Promise<void> {
  await fetch(`${normalizeBaseUrl(baseUrl)}/api/analyze/cancel`, {
    signal: AbortSignal.timeout(5000),
    method: "POST",
    headers: authHeaders(token, true),
    body: JSON.stringify(params),
  }).catch(() => {});
}

export interface LatestRunResponse {
  found: boolean;
  runId?: string;
  status?: "running" | "completed" | "error";
  result?: {
    runId: string;
    issueSnapshot: IssueSnapshot;
    result: AnalysisResult;
    repoContext: RepoContext;
    acpSessionId: string | null;
    agentId: string;
    elapsedMs: number;
    supplement: string | null;
  } | null;
  error?: {
    code: Extract<AnalyzeSseEvent, {type: "error"}>["code"];
    message: string;
    hint?: string;
  } | null;
  updatedAt?: number;
}

export async function fetchLatestRun(
  baseUrl: string,
  token: string,
  issueKey: string,
): Promise<LatestRunResponse> {
  const resp = await fetch(
    `${normalizeBaseUrl(baseUrl)}/api/runs/latest?issueKey=${encodeURIComponent(issueKey)}`,
    {
      headers: authHeaders(token, false),
      signal: AbortSignal.timeout(4000),
    },
  );
  if (!resp.ok) throw await readError(resp);
  return (await resp.json()) as LatestRunResponse;
}
