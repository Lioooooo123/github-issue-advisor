import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  MAX_COMMENTS_COUNT,
  MAX_COMMENTS_TOTAL_CHARS,
  MAX_ISSUE_BODY_CHARS,
  REPO_SLUG_REGEX,
  formatIssueKey,
  type IssueComment,
  type IssueSnapshot,
} from "@issue-advisor/shared";

const execFileAsync = promisify(execFile);

interface GhIssueJson {
  title: string;
  body?: string;
  state?: string;
  url?: string;
  labels?: Array<{ name?: string }>;
  comments?: Array<{
    id?: string;
    author?: { login?: string } | null;
    body?: string;
    createdAt?: string;
  }>;
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) {
    return { text: normalized, truncated: false };
  }
  return {
    text: `${normalized.slice(0, maxChars)}\n\n...[已截断，原长 ${normalized.length} 字符]`,
    truncated: true,
  };
}

function selectRecentComments(rawComments: IssueComment[]): {
  comments: IssueComment[];
  truncated: boolean;
} {
  const recent = rawComments.slice(-MAX_COMMENTS_COUNT);
  let truncated = rawComments.length > MAX_COMMENTS_COUNT;
  const kept: IssueComment[] = [];
  let totalChars = 0;

  // Walk from newest to oldest so we retain the most recent discussion within budget
  for (let i = recent.length - 1; i >= 0; i--) {
    const item = recent[i]!;
    const body = item.body.replace(/\r\n/g, "\n").trim();
    if (!body) continue;
    const remaining = MAX_COMMENTS_TOTAL_CHARS - totalChars;
    if (remaining <= 100) {
      truncated = true;
      break;
    }
    if (body.length > remaining) {
      kept.unshift({
        ...item,
        body: `${body.slice(0, remaining)}...[截断]`,
      });
      truncated = true;
      break;
    }
    kept.unshift({ ...item, body });
    totalChars += body.length;
  }

  return { comments: kept, truncated };
}

export async function isGhAuthenticated(): Promise<boolean> {
  try {
    await execFileAsync("gh", ["auth", "status"], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function fetchIssueViaGh(
  owner: string,
  repo: string,
  number: number,
): Promise<IssueSnapshot> {
  const { stdout } = await execFileAsync(
    "gh",
    [
      "issue",
      "view",
      String(number),
      "-R",
      `${owner}/${repo}`,
      "--json",
      "title,body,labels,comments,state,url",
    ],
    { timeout: 15_000, maxBuffer: 10 * 1024 * 1024 },
  );

  const data = JSON.parse(stdout) as GhIssueJson;
  const bodyRes = truncateText(data.body ?? "", MAX_ISSUE_BODY_CHARS);
  const rawComments: IssueComment[] = (data.comments ?? []).map((c) => ({
    id: c.id,
    author: c.author?.login ?? "ghost",
    body: c.body ?? "",
    createdAt: c.createdAt,
  }));
  const commentsRes = selectRecentComments(rawComments);

  return {
    key: formatIssueKey(owner, repo, number),
    owner,
    repo,
    number,
    url: data.url || `https://github.com/${owner}/${repo}/issues/${number}`,
    title: data.title || `#${number}`,
    body: bodyRes.text,
    labels: (data.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
    comments: commentsRes.comments,
    state: data.state,
    source: "gh",
    truncated: bodyRes.truncated || commentsRes.truncated,
    capturedAt: new Date().toISOString(),
  };
}

export async function fetchIssueViaRest(
  owner: string,
  repo: string,
  number: number,
): Promise<IssueSnapshot> {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "github-issue-advisor-acp/0.1",
  };
  const issueResp = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}`,
    { headers, signal: AbortSignal.timeout(12_000) },
  );
  if (!issueResp.ok) {
    throw new Error(`GitHub REST API failed (${issueResp.status})`);
  }
  const issueData = (await issueResp.json()) as {
    title?: string;
    body?: string | null;
    state?: string;
    html_url?: string;
    labels?: Array<{ name?: string } | string>;
    comments?: number;
  };

  let rawComments: IssueComment[] = [];
  const commentCount = issueData.comments ?? 0;
  if (commentCount > 0) {
    try {
      const lastPage = Math.ceil(commentCount / 30);
      const fetchPage = async (page: number): Promise<IssueComment[]> => {
        const resp = await fetch(
          `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}/comments?per_page=30&page=${page}`,
          { headers, signal: AbortSignal.timeout(10_000) },
        );
        if (!resp.ok) return [];
        const list = (await resp.json()) as Array<{
          id?: number; user?: { login?: string } | null; body?: string; created_at?: string;
        }>;
        return list.map(c => ({
          id: c.id !== undefined ? String(c.id) : undefined,
          author: c.user?.login ?? "ghost",
          body: c.body ?? "",
          createdAt: c.created_at,
        }));
      };
      rawComments = await fetchPage(lastPage);
      if (lastPage > 1 && rawComments.length < MAX_COMMENTS_COUNT) {
        rawComments = [...await fetchPage(lastPage - 1), ...rawComments];
      }
    } catch {
      // Non-fatal: continue with issue title/body
    }
  }

  const bodyRes = truncateText(issueData.body ?? "", MAX_ISSUE_BODY_CHARS);
  const commentsRes = selectRecentComments(rawComments);
  const labels = (issueData.labels ?? [])
    .map((l) => (typeof l === "string" ? l : (l.name ?? "")))
    .filter(Boolean);

  return {
    key: formatIssueKey(owner, repo, number),
    owner,
    repo,
    number,
    url: issueData.html_url || `https://github.com/${owner}/${repo}/issues/${number}`,
    title: issueData.title || `#${number}`,
    body: bodyRes.text,
    labels,
    comments: commentsRes.comments,
    state: issueData.state?.toUpperCase(),
    source: "github_api",
    truncated: bodyRes.truncated || commentsRes.truncated || commentCount > rawComments.length,
    capturedAt: new Date().toISOString(),
  };
}

export async function fetchIssueWithFallback(
  owner: string,
  repo: string,
  number: number,
): Promise<IssueSnapshot> {
  if (!REPO_SLUG_REGEX.test(owner) || !REPO_SLUG_REGEX.test(repo) || !Number.isInteger(number) || number <= 0) {
    throw new Error("Invalid owner, repo, or issue number");
  }

  try {
    return await fetchIssueViaGh(owner, repo, number);
  } catch (ghErr) {
    try {
      return await fetchIssueViaRest(owner, repo, number);
    } catch (restErr) {
      throw new Error(
        `Failed to fetch issue via gh (${ghErr instanceof Error ? ghErr.message : String(ghErr)}) and REST (${restErr instanceof Error ? restErr.message : String(restErr)})`,
      );
    }
  }
}
