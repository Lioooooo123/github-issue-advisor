import { parseGitHubIssueUrl } from "@issue-advisor/shared";

export const TRIGGER_BUTTON_ID = "github-issue-advisor-acp-trigger";

const headerButtonStyle = [
  "display: inline-flex",
  "align-items: center",
  "gap: 6px",
  "height: 28px",
  "padding: 0 10px",
  "border-radius: 6px",
  "border: 1px solid rgba(31, 136, 61, 0.45)",
  "background: #1f883d",
  "color: #ffffff",
  "font-size: 12px",
  "font-weight: 600",
  "line-height: 1",
  "cursor: pointer",
  "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
  "white-space: nowrap",
  "box-shadow: 0 1px 0 rgba(31,35,40,0.1)",
].join(";");

export interface SyncButtonDeps {
  doc: Document;
  getHref: () => string;
  getCachedVersionCount: (issueKey: string) => Promise<number>;
  onTriggerClick: (issueUrl: string) => void;
}

export function createButtonSynchronizer(deps: SyncButtonDeps) {
  let lastHref = "";
  let syncSeq = 0;

  const removeExistingButtons = () => {
    const all = deps.doc.querySelectorAll(`#${TRIGGER_BUTTON_ID}`);
    for (const el of all) el.remove();
  };

  const createButton = (versionCount: number): HTMLButtonElement => {
    const btn = deps.doc.createElement("button");
    btn.id = TRIGGER_BUTTON_ID;
    btn.type = "button";
    btn.setAttribute("data-issue-advisor-trigger", "true");
    btn.style.cssText = headerButtonStyle;

    const svgNs = "http://www.w3.org/2000/svg";
    const svg = deps.doc.createElementNS(svgNs, "svg");
    svg.setAttribute("width", "14");
    svg.setAttribute("height", "14");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("fill", "currentColor");
    const pathEl = deps.doc.createElementNS(svgNs, "path");
    pathEl.setAttribute(
      "d",
      "M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Z",
    );
    svg.appendChild(pathEl);

    const label = deps.doc.createElement("span");
    label.textContent =
      versionCount > 0 ? `查看处理建议 · v${versionCount}` : "生成处理建议";

    btn.appendChild(svg);
    btn.appendChild(label);

    btn.addEventListener("mouseenter", () => {
      btn.style.background = "#1a7f37";
    });
    btn.addEventListener("mouseleave", () => {
      btn.style.background = "#1f883d";
    });
    btn.addEventListener("click", () => {
      deps.onTriggerClick(deps.getHref());
    });

    return btn;
  };

  const findMountContainer = (): { container: Element; floating: boolean } => {
    const headerSelectors = [
      '[data-component="PH_Actions"]',
      '[data-testid="issue-header"] [class*="Actions"]',
      ".gh-header-actions",
    ];
    for (const sel of headerSelectors) {
      const el = deps.doc.querySelector(sel);
      if (el) return { container: el, floating: false };
    }
    return { container: deps.doc.body, floating: true };
  };

  const syncButton = async (forceRefresh = false): Promise<void> => {
    const href = deps.getHref();
    const parsed = parseGitHubIssueUrl(href);
    if (!parsed) {
      lastHref = "";
      removeExistingButtons();
      return;
    }

    const existing = deps.doc.getElementById(TRIGGER_BUTTON_ID);
    if (!forceRefresh && lastHref === href && existing) {
      if (existing.dataset.floating === "true") {
        const { container, floating } = findMountContainer();
        if (!floating) {
          existing.dataset.floating = "false";
          existing.style.cssText = headerButtonStyle;
          if ("moveBefore" in container && typeof container.moveBefore === "function") container.moveBefore(existing, container.firstChild);
          else container.prepend(existing);
        }
      }
      return;
    }

    // Sequence guard prevents duplicate buttons when concurrent calls resolve out of order (M8)
    const seq = ++syncSeq;
    lastHref = href;

    const versionCount = await deps.getCachedVersionCount(parsed.key);
    if (seq !== syncSeq || deps.getHref() !== href) {
      return;
    }

    // Always clear any existing trigger right before inserting so there is strictly at most 1 button
    removeExistingButtons();
    const btn = createButton(versionCount);
    const { container, floating } = findMountContainer();
    btn.dataset.floating = String(floating);
    if (floating) {
      btn.style.position = "fixed";
      btn.style.right = "20px";
      btn.style.bottom = "20px";
      btn.style.zIndex = "9999";
      btn.style.height = "34px";
      btn.style.padding = "0 14px";
      btn.style.boxShadow = "0 4px 12px rgba(0, 0, 0, 0.25)";
    }
    container.prepend(btn);
  };

  return {
    syncButton,
    removeExistingButtons,
    getLastHref: () => lastHref,
  };
}
