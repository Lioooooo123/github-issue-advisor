import {
  MAX_ISSUE_BODY_CHARS,
  parseGitHubIssueUrl,
  type IssueSnapshot,
} from "@issue-advisor/shared";

export interface RawDomIssueExtract {
  title: string;
  body: string;
  labels: string[];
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

  let body = "";
  if (bodyEl) {
    const clone = bodyEl.cloneNode(true) as HTMLElement;
    // Remove copy-code buttons and sr-only noise inside markdown body
    for (const noise of clone.querySelectorAll("clipboard-copy, button, .sr-only, script, style")) {
      noise.remove();
    }
    // Expand <details> content so collapsed stack traces are preserved
    for (const details of clone.querySelectorAll("details")) {
      details.setAttribute("open", "true");
    }
    body = (clone.textContent ?? "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  let truncated = false;
  if (body.length > maxBodyChars) {
    body = `${body.slice(0, maxBodyChars)}\n\n...[已截断，原长 ${body.length} 字符]`;
    truncated = true;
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
    args: [MAX_ISSUE_BODY_CHARS],
    func: (maxChars: number): RawDomIssueExtract | null => {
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

      let body = "";
      if (bodyEl) {
        const clone = bodyEl.cloneNode(true) as HTMLElement;
        for (const noise of clone.querySelectorAll("clipboard-copy, button, .sr-only, script, style")) {
          noise.remove();
        }
        for (const details of clone.querySelectorAll("details")) {
          details.setAttribute("open", "true");
        }
        body = (clone.textContent ?? "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
      }

      let truncated = false;
      if (body.length > maxChars) {
        body = `${body.slice(0, maxChars)}\n\n...[已截断，原长 ${body.length} 字符]`;
        truncated = true;
      }

      const labels = new Set<string>();
      for (const node of document.querySelectorAll(
        '[data-testid="issue-labels"] a, [data-testid="sidebar-labels-section"] a, .IssueLabel',
      )) {
        const text = node.textContent?.trim();
        if (text && text.length <= 60) labels.add(text);
      }

      return { title, body, labels: Array.from(labels), truncated };
    },
  });

  const raw = injected[0]?.result;
  if (!raw) return null;

  return {
    key: parsed.key,
    owner: parsed.owner,
    repo: parsed.repo,
    number: parsed.number,
    url: parsed.canonicalUrl,
    title: raw.title,
    body: raw.body,
    labels: raw.labels,
    comments: [],
    source: "dom",
    truncated: raw.truncated,
    capturedAt: new Date().toISOString(),
  };
}
