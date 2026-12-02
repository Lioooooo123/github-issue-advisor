import { DEFAULT_BRIDGE_URL, type IssueSession } from "@issue-advisor/shared";

export interface ExtensionSettings {
  bridgeUrl: string;
  token: string;
  preferredLocalPaths: Record<string, string>;
  allowUnverifiedReadOnly: boolean;
}

export interface PendingAction {
  tabId: number;
  issueUrl: string;
  autoAnalyze: boolean;
  requestedAt: number;
}

const SETTINGS_KEY = "advisor:settings";
const SESSION_PREFIX = "advisor:issue:";
const PENDING_ACTION_KEY = "advisor:pendingAction";

export async function loadSettings(): Promise<ExtensionSettings> {
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  const raw = (data[SETTINGS_KEY] ?? {}) as Partial<ExtensionSettings>;
  return {
    bridgeUrl: raw.bridgeUrl || DEFAULT_BRIDGE_URL,
    token: raw.token ?? "",
    preferredLocalPaths: raw.preferredLocalPaths ?? {},
    allowUnverifiedReadOnly: Boolean(raw.allowUnverifiedReadOnly),
  };
}

export async function saveSettings(patch: Partial<ExtensionSettings>): Promise<ExtensionSettings> {
  const current = await loadSettings();
  const next: ExtensionSettings = {
    ...current,
    ...patch,
    preferredLocalPaths: {
      ...current.preferredLocalPaths,
      ...(patch.preferredLocalPaths ?? {}),
    },
  };
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

export async function loadIssueSession(issueKey: string): Promise<IssueSession | null> {
  const storageKey = `${SESSION_PREFIX}${issueKey}`;
  const data = await chrome.storage.local.get(storageKey);
  return (data[storageKey] as IssueSession | undefined) ?? null;
}

export async function saveIssueSession(session: IssueSession): Promise<void> {
  const storageKey = `${SESSION_PREFIX}${session.issueSnapshot.key}`;
  await chrome.storage.local.set({ [storageKey]: session });
}

export async function clearIssueSession(issueKey: string): Promise<void> {
  await chrome.storage.local.remove(`${SESSION_PREFIX}${issueKey}`);
}

export async function consumePendingAction(tabId?: number): Promise<PendingAction | null> {
  const data = await chrome.storage.session.get(PENDING_ACTION_KEY);
  const action = data[PENDING_ACTION_KEY] as PendingAction | undefined;
  if (!action) return null;
  if (tabId !== undefined && action.tabId !== tabId) return null;
  // Expire stale pending actions (>30s)
  if (Date.now() - action.requestedAt > 30_000) {
    await chrome.storage.session.remove(PENDING_ACTION_KEY);
    return null;
  }
  await chrome.storage.session.remove(PENDING_ACTION_KEY);
  return action;
}
