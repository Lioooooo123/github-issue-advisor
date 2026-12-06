import { parseGitHubIssueUrl } from "@issue-advisor/shared";

const PENDING_ACTION_KEY = "advisor:pendingAction";

export default defineBackground(() => {
  // Clicking the toolbar icon always opens the Side Panel as a reliable fallback
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => {});

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message !== "object") return;

    if (message.type === "OPEN_AND_ANALYZE") {
      const tabId = sender.tab?.id;
      const issueUrl =
        typeof message.issueUrl === "string" ? message.issueUrl : (sender.tab?.url ?? "");

      if (tabId !== undefined) {
        // CRITICAL: Call chrome.sidePanel.open synchronously FIRST inside onMessage
        // with zero preceding `await` so the user gesture from the content script is preserved.
        const openPromise = chrome.sidePanel.open({ tabId });

        // Store pending action for cold-start mount; an already-open Side Panel will consume
        // and clear it immediately when receiving SIDEPANEL_TRIGGER_ANALYZE (M7).
        void chrome.storage.session.set({
          [PENDING_ACTION_KEY]: {
            tabId,
            issueUrl,
            autoAnalyze: true,
            requestedAt: Date.now(),
          },
        });

        chrome.runtime
          .sendMessage({
            type: "SIDEPANEL_TRIGGER_ANALYZE",
            windowId: sender.tab?.windowId,
            tabId,
            issueUrl,
          })
          .catch(() => {
            // Side panel not mounted yet; it will consume pendingAction on mount
          });

        openPromise
          .then(() => sendResponse({ ok: true }))
          .catch((err) => sendResponse({ ok: false, error: String(err) }));
        return true;
      }

      sendResponse({ ok: false, error: "No tabId on sender" });
      return;
    }

    if (message.type === "GET_ACTIVE_TAB_INFO") {
      chrome.tabs
        .query({ active: true, lastFocusedWindow: true })
        .then((tabs) => {
          const tab = tabs[0];
          sendResponse({
            tabId: tab?.id ?? null,
            url: tab?.url ?? "",
          });
        })
        .catch(() => sendResponse({ tabId: null, url: "" }));
      return true;
    }
  });

  // Notify Side Panel when an active GitHub tab navigates to a different Issue via Turbo/pushState
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!changeInfo.url) return;
    if (!changeInfo.url.startsWith("https://github.com/")) return;
    const parsed = parseGitHubIssueUrl(changeInfo.url);
    chrome.runtime
      .sendMessage({
        type: "TAB_ISSUE_NAVIGATED",
        windowId: tab.windowId,
        tabId,
        url: changeInfo.url,
        issueKey: parsed?.key ?? null,
        isActive: Boolean(tab.active),
        fromTabSwitch: false,
      })
      .catch(() => {});
  });

  // Notify Side Panel when the user switches tabs to another GitHub Issue page
  chrome.tabs.onActivated.addListener(({ tabId }) => {
    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (!tab.url || !tab.url.startsWith("https://github.com/")) return;
        const parsed = parseGitHubIssueUrl(tab.url);
        if (!parsed) return;
        chrome.runtime
          .sendMessage({
            type: "TAB_ISSUE_NAVIGATED",
            windowId: tab.windowId,
            tabId,
            url: tab.url,
            issueKey: parsed.key,
            isActive: true,
            fromTabSwitch: true,
          })
          .catch(() => {});
      })
      .catch(() => {});
  });
});
