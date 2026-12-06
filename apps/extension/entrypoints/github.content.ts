import { parseGitHubIssueUrl, type IssueSession } from "@issue-advisor/shared";
import { TRIGGER_BUTTON_ID, createButtonSynchronizer } from "../utils/content-button.js";

export default defineContentScript({
  matches: ["https://github.com/*"],
  runAt: "document_idle",
  main() {
    const syncer = createButtonSynchronizer({
      doc: document,
      getHref: () => window.location.href,
      getCachedVersionCount: async (issueKey) => {
        try {
          const storageKey = `advisor:issue:${issueKey}`;
          const data = await chrome.storage.local.get(storageKey);
          const session = data[storageKey] as IssueSession | undefined;
          return session?.versions?.length ?? 0;
        } catch {
          return 0;
        }
      },
      onTriggerClick: (issueUrl) => {
        chrome.runtime.sendMessage({ type: "OPEN_AND_ANALYZE", issueUrl }, () => {
          void chrome.runtime.lastError;
        });
      },
    });

    let queued = false;
    const syncAfterMutation = () => {
      queued = false;
      const parsed = parseGitHubIssueUrl(window.location.href);
      const button = document.getElementById(TRIGGER_BUTTON_ID);
      if (!parsed) {
        if (button) syncer.removeExistingButtons();
        return;
      }
      if (
        !button || button.dataset.floating === "true" ||
        syncer.getLastHref() !== window.location.href
      ) {
        void syncer.syncButton();
      }
    };
    const observer = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(syncAfterMutation);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });

    window.addEventListener("popstate", () => void syncer.syncButton());
    document.addEventListener("turbo:load", () => void syncer.syncButton());
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      const parsed = parseGitHubIssueUrl(window.location.href);
      if (parsed && changes[`advisor:issue:${parsed.key}`]) {
        void syncer.syncButton(true);
      }
    });

    void syncer.syncButton();
  },
});
