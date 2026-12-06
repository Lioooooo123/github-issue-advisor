import { useEffect, useRef, useState, type RefObject } from "react";
import { parseGitHubIssueUrl, type BridgeHealth } from "@issue-advisor/shared";
import type { connectBridge } from "../../utils/auto-connect.js";
import { consumePendingAction, loadSettings, type ExtensionSettings } from "../../utils/storage.js";
import type { ActiveProgressState } from "./session-state.js";

export interface TabNavigation {
  url: string;
  issueKey: string;
  tabId?: number;
}

interface PanelTabsOptions {
  settings: ExtensionSettings | null;
  health: BridgeHealth | null;
  activeUrl: string;
  navigation: RefObject<number>;
  currentIssueKeyRef: RefObject<string | null>;
  progressRef: RefObject<ActiveProgressState | null>;
  checkBridge: typeof connectBridge;
  loadOrRecoverIssue: (url: string, cfg: ExtensionSettings, health: BridgeHealth | null, autoAnalyzeTab?: number | null) => Promise<void>;
  onAnalyzeTrigger: () => void;
  setNavSwitchPrompt: (target: TabNavigation) => void;
}

async function queryActiveTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    return { tabId: tab?.id ?? null, url: tab?.url ?? "" };
  } catch {
    return { tabId: null, url: "" };
  }
}

export function usePanelTabs({
  settings, health, activeUrl, navigation, currentIssueKeyRef, progressRef,
  checkBridge, loadOrRecoverIssue, onAnalyzeTrigger, setNavSwitchPrompt,
}: PanelTabsOptions) {
  const [activeTabId, setActiveTabId] = useState<number | null>(null);
  const [restoringInitialIssue, setRestoringInitialIssue] = useState(true);
  const windowId = useRef<number | undefined>(undefined);

  // Initial mount: load settings, check bridge, read active tab & consume pending action
  useEffect(() => {
    let mounted = true;
    const initialNavigation = navigation.current;
    void (async () => {
      windowId.current = (await chrome.windows?.getCurrent?.().catch(() => undefined))?.id;
      const saved = await loadSettings();
      if (!mounted) return;
      const { settings: cfg, health: h } = await checkBridge(saved);
      if (!mounted) return;

      const tab = await queryActiveTab();
      if (!mounted || navigation.current !== initialNavigation) return;
      setActiveTabId(tab.tabId);

      const pending = await consumePendingAction(tab.tabId ?? undefined);
      if (!mounted || navigation.current !== initialNavigation) return;
      const targetUrl = pending?.issueUrl || tab.url;
      await loadOrRecoverIssue(targetUrl, cfg, h, pending?.autoAnalyze ? pending.tabId ?? tab.tabId : undefined);
    })().finally(() => {
      if (mounted) setRestoringInitialIssue(false);
    });

    return () => {
      mounted = false;
    };
  }, [checkBridge, loadOrRecoverIssue, navigation]);

  // Listen to messages from background (button click while panel already open & same-tab navigation)
  useEffect(() => {
    const listener = (msg: unknown) => {
      if (!msg || typeof msg !== "object") return;
      const m = msg as Record<string, unknown>;

      if (typeof windowId.current === "number" && typeof m.windowId === "number" && windowId.current !== m.windowId) return;
      if (m.type === "SIDEPANEL_TRIGGER_ANALYZE" && typeof m.issueUrl === "string" && settings) {
        onAnalyzeTrigger();
        // M7: Immediately clear pendingAction so a later remount won't double-trigger
        void consumePendingAction(typeof m.tabId === "number" ? m.tabId : undefined);
        const parsed = parseGitHubIssueUrl(m.issueUrl);
        // M7: Ignore duplicate clicks when this exact issue is already running
        if (parsed && parsed.key === currentIssueKeyRef.current && progressRef.current) {
          return;
        }
        const tId = typeof m.tabId === "number" ? m.tabId : activeTabId;
        setActiveTabId(tId);
        const url = m.issueUrl;
        const request = ++navigation.current;
        void (async () => {
          const connection = health ? { settings, health } : await checkBridge(settings);
          if (request !== navigation.current) return;
          await loadOrRecoverIssue(url, connection.settings, connection.health, tId);
        })();
      }

      if (m.type === "TAB_ISSUE_NAVIGATED" && typeof m.url === "string" && m.isActive) {
        const fromTabSwitch = Boolean(m.fromTabSwitch);
        const targetTabId = typeof m.tabId === "number" ? m.tabId : undefined;
        if (!fromTabSwitch && activeTabId !== null && targetTabId !== activeTabId) return;
        const nextParsed = parseGitHubIssueUrl(m.url);
        if (nextParsed && nextParsed.key !== currentIssueKeyRef.current) {
          setNavSwitchPrompt({ url: m.url, issueKey: nextParsed.key, tabId: targetTabId });
        }
      }
    };

    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [activeTabId, checkBridge, currentIssueKeyRef, health, loadOrRecoverIssue, navigation, onAnalyzeTrigger, progressRef, setNavSwitchPrompt, settings]);

  const reconnect = async () => {
    if (!settings) return;
    const key = currentIssueKeyRef.current;
    const request = navigation.current;
    const connection = await checkBridge(settings);
    if (request !== navigation.current) return;
    if (key && key === currentIssueKeyRef.current && connection.health) {
      await loadOrRecoverIssue(activeUrl, connection.settings, connection.health);
    } else if (!key && !currentIssueKeyRef.current && connection.health) {
      const tab = await queryActiveTab();
      if (request === navigation.current && parseGitHubIssueUrl(tab.url)) {
        setActiveTabId(tab.tabId);
        await loadOrRecoverIssue(tab.url, connection.settings, connection.health);
      }
    }
  };

  const detectActiveTab = async () => {
    if (!settings) return;
    const tab = await queryActiveTab();
    setActiveTabId(tab.tabId);
    await loadOrRecoverIssue(tab.url, settings, health);
  };

  return { activeTabId, setActiveTabId, restoringInitialIssue, reconnect, detectActiveTab };
}
