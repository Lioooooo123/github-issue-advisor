import { describe, expect, it } from "vitest";
import { extractIssueFromDocument } from "../dom-extractor.js";

describe("extractIssueFromDocument", () => {
  it("extracts title, markdown body (including expanded details, excluding hidden form & buttons), and labels from modern GitHub DOM", () => {
    document.body.innerHTML = `
      <main>
        <div data-testid="issue-header">
          <h1><span data-testid="issue-title">Login fails with 500 under load</span></h1>
        </div>
        <div data-testid="issue-body">
          <form hidden>
            <div class="markdown-body">Hidden preview duplicate</div>
          </form>
          <div class="markdown-body">
            <p>Crash in <code>src/auth/session.ts</code>.</p>
            <pre><code>Error: SessionNotFound</code><button>Copy</button></pre>
            <details>
              <summary>Stack trace</summary>
              <p>at getSession (src/auth/session.ts:42)</p>
            </details>
          </div>
        </div>
        <div data-testid="issue-labels">
          <a>bug</a>
          <a>area:auth</a>
        </div>
      </main>
    `;

    const extracted = extractIssueFromDocument(document);
    expect(extracted).not.toBeNull();
    expect(extracted?.title).toBe("Login fails with 500 under load");
    expect(extracted?.body).toContain("src/auth/session.ts");
    expect(extracted?.body).toContain("at getSession (src/auth/session.ts:42)");
    expect(extracted?.body).not.toContain("Hidden preview duplicate");
    expect(extracted?.body).not.toContain("Copy");
    expect(extracted?.labels).toEqual(["bug", "area:auth"]);
    expect(extracted?.truncated).toBe(false);
  });

  it("handles empty body gracefully and truncates overly long body", () => {
    document.body.innerHTML = `
      <main>
        <h1 data-testid="issue-title">Empty body issue</h1>
      </main>
    `;
    const empty = extractIssueFromDocument(document);
    expect(empty?.title).toBe("Empty body issue");
    expect(empty?.body).toBe("");

    document.body.innerHTML = `
      <main>
        <h1 data-testid="issue-title">Long issue</h1>
        <div data-testid="issue-body"><div class="markdown-body">${"a".repeat(200)}</div></div>
      </main>
    `;
    const truncated = extractIssueFromDocument(document, 100);
    expect(truncated?.truncated).toBe(true);
    expect(truncated?.body).toContain("已截断");
  });
});
