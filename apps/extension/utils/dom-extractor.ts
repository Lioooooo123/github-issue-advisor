import {
  MAX_COMMENTS_COUNT,
  MAX_COMMENTS_TOTAL_CHARS,
  MAX_ISSUE_BODY_CHARS,
  parseGitHubIssueUrl,
  type IssueComment,
  type IssueSnapshot,
} from "@issue-advisor/shared";

export interface RawDomIssueExtract {
  title: string;
  body: string;
  labels: string[];
  comments: IssueComment[];
  truncated: boolean;
}

/**
 * Self-contained DOM extractor for modern GitHub Issue pages.
 * Designed so the core extraction logic can run both in unit tests (passing doc)
 * and via chrome.scripting.executeScript (self-contained without closures).
 */
export function extractIssueFromDocument(
  doc: Document,
  maxBodyChars: number = MAX_ISSUE_BODY_CHARS,
  maxCommentsCount: number = MAX_COMMENTS_COUNT,
  maxCommentsChars: number = MAX_COMMENTS_TOTAL_CHARS,
): RawDomIssueExtract | null {
  const titleSelectors = [
    '[data-testid="issue-title"]',
    'h1[data-component="PH_Title"] bdi',
    'h1 bdi.markdown-title',
    "main h1",
  ];

  let title = "";
  for (const sel of titleSelectors) {
    const el = doc.querySelector(sel);
    const text = el?.textContent?.trim();
    if (text) {
      title = text;
      break;
    }
  }
  if (!title) return null;

  const cleanMarkdownText = (el: Element): string => {
    const clone = el.cloneNode(true) as HTMLElement;
    for (const noise of clone.querySelectorAll("clipboard-copy, button, .sr-only, script, style")) {
      noise.remove();
    }
    for (const details of clone.querySelectorAll("details")) {
      details.setAttribute("open", "true");
    }
    return (clone.textContent ?? "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  };

  const bodySelectors = [
    '[data-testid="issue-body"] .markdown-body',
    '[data-testid="issue-body-viewer"] .markdown-body',
    '[data-testid="issue-viewer-issue-container"] .markdown-body',
    ".js-issue-row .markdown-body",
    "main .markdown-body",
  ];

  let bodyEl: Element | null = null;
  for (const sel of bodySelectors) {
    const candidates = Array.from(doc.querySelectorAll(sel));
    const visible = candidates.find((el) => {
      // Ignore hidden edit form previews / textareas
      if (el.closest("form, textarea, [hidden], [aria-hidden='true']")) return false;
      return true;
    });
    if (visible) {
      bodyEl = visible;
      break;
    }
  }

  let body = bodyEl ? cleanMarkdownText(bodyEl) : "";

  let truncated = false;
  if (body.length > maxBodyChars) {
    body = `${body.slice(0, maxBodyChars)}\n\n...[已截断，原长 ${body.length} 字符]`;
    truncated = true;
  }

  // Extract recent visible comments (skipping the issue OP body itself)
  const commentContainers = Array.from(
    doc.querySelectorAll(
      '[data-testid^="comment-viewer-outer-box"], .react-issue-comment, [data-testid="issue-comment"], .timeline-comment',
    ),
  );
  const rawComments: IssueComment[] = [];
  const seenCommentBodies = new Set<Element>();
  for (const container of commentContainers) {
    if (bodyEl && container.contains(bodyEl)) continue;
    const commentMd = Array.from(container.querySelectorAll(".markdown-body")).find(
      (el) =>
        !el.closest("form, textarea, [hidden], [aria-hidden='true']") &&
        !el.parentElement?.closest(".markdown-body"),
    );
    if (!commentMd || commentMd === bodyEl || seenCommentBodies.has(commentMd)) continue;
    seenCommentBodies.add(commentMd);
    const commentBody = cleanMarkdownText(commentMd);
    if (!commentBody) continue;
    const authorEl = container.querySelector(
      '[data-testid="avatar-link"], a.author, [data-hovercard-type="user"]',
    );
    const author = authorEl?.textContent?.trim().replace(/^@/, "") || "unknown";
    rawComments.push({ author, body: commentBody });
  }

  const recentComments = rawComments.slice(-maxCommentsCount);
  if (rawComments.length > maxCommentsCount) truncated = true;
  const comments: IssueComment[] = [];
  let commentChars = 0;
  for (let i = recentComments.length - 1; i >= 0; i--) {
    const item = recentComments[i]!;
    const remaining = maxCommentsChars - commentChars;
    if (remaining <= 100) {
      truncated = true;
      break;
    }
    if (item.body.length > remaining) {
      comments.unshift({
        ...item,
        body: `${item.body.slice(0, remaining)}...[截断]`,
      });
      truncated = true;
      break;
    }
    comments.unshift(item);
    commentChars += item.body.length;
  }

  const labelSet = new Set<string>();
  const labelNodes = doc.querySelectorAll(
    '[data-testid="issue-labels"] a, [data-testid="sidebar-labels-section"] a, .IssueLabel',
  );
  for (const node of labelNodes) {
    const text = node.textContent?.trim();
    if (text && text.length <= 60) {
      labelSet.add(text);
    }
  }

  return {
    title,
    body,
    labels: Array.from(labelSet),
    comments,
    truncated,
  };
}

/**
 * Runs inside the active GitHub tab via chrome.scripting.executeScript as a fallback
 * when gh CLI and GitHub REST API are both unavailable.
 */
export async function extractIssueFromTabDom(
  tabId: number,
  tabUrl: string,
): Promise<IssueSnapshot | null> {
  const parsed = parseGitHubIssueUrl(tabUrl);
  if (!parsed) return null;

  const injected = await chrome.scripting.executeScript({
    target: { tabId },
    args: [MAX_ISSUE_BODY_CHARS, MAX_COMMENTS_COUNT, MAX_COMMENTS_TOTAL_CHARS],
    func: (
      maxChars: number,
      maxComments: number,
      maxCommentChars: number,
    ): (RawDomIssueExtract & { pageUrl: string }) | null => {
      const titleSelectors = [
        '[data-testid="issue-title"]',
        'h1[data-component="PH_Title"] bdi',
        "h1 bdi.markdown-title",
        "main h1",
      ];
      let title = "";
      for (const sel of titleSelectors) {
        const el = document.querySelector(sel);
        const text = el?.textContent?.trim();
        if (text) {
          title = text;
          break;
        }
      }
      if (!title) return null;

      const cleanMd = (el: Element): string => {
        const clone = el.cloneNode(true) as HTMLElement;
        for (const noise of clone.querySelectorAll(
          "clipboard-copy, button, .sr-only, script, style",
        )) {
          noise.remove();
        }
        for (const details of clone.querySelectorAll("details")) {
          details.setAttribute("open", "true");
        }
        return (clone.textContent ?? "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
      };

      const bodySelectors = [
        '[data-testid="issue-body"] .markdown-body',
        '[data-testid="issue-body-viewer"] .markdown-body',
        '[data-testid="issue-viewer-issue-container"] .markdown-body',
        "main .markdown-body",
      ];
      let bodyEl: Element | null = null;
      for (const sel of bodySelectors) {
        const found = Array.from(document.querySelectorAll(sel)).find(
          (el) => !el.closest("form, textarea, [hidden], [aria-hidden='true']"),
        );
        if (found) {
          bodyEl = found;
          break;
        }
      }

      let body = bodyEl ? cleanMd(bodyEl) : "";

      let truncated = false;
      if (body.length > maxChars) {
        body = `${body.slice(0, maxChars)}\n\n...[已截断，原长 ${body.length} 字符]`;
        truncated = true;
      }

      const rawComments: Array<{ author: string; body: string }> = [];
      const seenBodies = new Set<Element>();
      for (const container of document.querySelectorAll(
        '[data-testid^="comment-viewer-outer-box"], .react-issue-comment, [data-testid="issue-comment"], .timeline-comment',
      )) {
        if (bodyEl && container.contains(bodyEl)) continue;
        const commentMd = Array.from(container.querySelectorAll(".markdown-body")).find(
          (el) =>
            !el.closest("form, textarea, [hidden], [aria-hidden='true']") &&
            !el.parentElement?.closest(".markdown-body"),
        );
        if (!commentMd || commentMd === bodyEl || seenBodies.has(commentMd)) continue;
        seenBodies.add(commentMd);
        const text = cleanMd(commentMd);
        if (!text) continue;
        const authorEl = container.querySelector(
          '[data-testid="avatar-link"], a.author, [data-hovercard-type="user"]',
        );
        const author = authorEl?.textContent?.trim().replace(/^@/, "") || "unknown";
        rawComments.push({ author, body: text });
      }

      const recent = rawComments.slice(-maxComments);
      if (rawComments.length > maxComments) truncated = true;
      const comments: Array<{ author: string; body: string }> = [];
      let totalCommentChars = 0;
      for (let i = recent.length - 1; i >= 0; i--) {
        const item = recent[i]!;
        const remaining = maxCommentChars - totalCommentChars;
        if (remaining <= 100) {
          truncated = true;
          break;
        }
        if (item.body.length > remaining) {
          comments.unshift({ ...item, body: `${item.body.slice(0, remaining)}...[截断]` });
          truncated = true;
          break;
        }
        comments.unshift(item);
        totalCommentChars += item.body.length;
      }

      const labels = new Set<string>();
      for (const node of document.querySelectorAll(
        '[data-testid="issue-labels"] a, [data-testid="sidebar-labels-section"] a, .IssueLabel',
      )) {
        const text = node.textContent?.trim();
        if (text && text.length <= 60) labels.add(text);
      }

      return { pageUrl: location.href, title, body, labels: Array.from(labels), comments, truncated };
    },
  });

  const raw = injected[0]?.result;
  if (!raw || parseGitHubIssueUrl(raw.pageUrl)?.key !== parsed.key) return null;

  return {
    key: parsed.key,
    owner: parsed.owner,
    repo: parsed.repo,
    number: parsed.number,
    url: parsed.canonicalUrl,
    title: raw.title,
    body: raw.body,
    labels: raw.labels,
    comments: raw.comments,
    source: "dom",
    truncated: raw.truncated,
    capturedAt: new Date().toISOString(),
  };
}
