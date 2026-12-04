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

  it("extracts visible issue comments in DOM fallback while ignoring hidden previews", () => {
    document.body.innerHTML = `
      <main>
        <div data-testid="issue-header">
          <h1><span data-testid="issue-title">Crash on startup</span></h1>
        </div>
        <div data-testid="issue-body">
          <div class="markdown-body"><p>Main issue body</p></div>
        </div>
        <div class="react-issue-comment">
          <div data-testid="comment-viewer-outer-box-IC_kwDODqUnoM8AAAABsncApQ">
            <div data-testid="comment-header">
              <a data-testid="avatar-link" href="/alice">alice</a>
            </div>
            <div class="markdown-body">
              <div class="markdown-body safe-html-box"><p>Reproduced on macOS 15 with Node 22.</p><button>Copy</button></div>
            </div>
          </div>
        </div>
        <div data-testid="issue-comment">
          <a class="author" href="/bob">bob</a>
          <form hidden><div class="markdown-body">Hidden edit preview</div></form>
          <div class="markdown-body"><p>Same here, stack points to config.ts.</p></div>
        </div>
      </main>
    `;

    const extracted = extractIssueFromDocument(document);
    expect(extracted?.comments).toHaveLength(2);
    expect(extracted?.comments[0]).toEqual({
      author: "alice",
      body: "Reproduced on macOS 15 with Node 22.",
    });
    expect(extracted?.comments[1]).toEqual({
      author: "bob",
      body: "Same here, stack points to config.ts.",
    });
  });
});
