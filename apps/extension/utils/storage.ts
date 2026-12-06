import { DEFAULT_BRIDGE_URL, IssueVersionSchema, type IssueSession } from "@issue-advisor/shared";

export interface ExtensionSettings {
  bridgeUrl: string;
  token: string;
  preferredLocalPaths: Record<string, string>;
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

function storedSession(value: unknown): IssueSession | null {
  if (!value || typeof value !== "object") return null;
  const session = value as Partial<IssueSession>;
  if (!session.issueSnapshot?.key || typeof session.issueSnapshot.key !== "string" ||
      !Array.isArray(session.versions)) return null;
  if (!session.versions.every(v => v && typeof v === "object")) return null;
  return session as IssueSession;
}

export async function loadIssueSession(issueKey: string): Promise<IssueSession | null> {
  const storageKey = `${SESSION_PREFIX}${issueKey}`;
  const data = await chrome.storage.local.get(storageKey);
  const session = storedSession(data[storageKey]);
  if (!session || session.issueSnapshot.key !== issueKey) return null;
  const versions = [];
  for (const version of session.versions) {
    // Older history entries may contain only a timestamp.
    if (version.result === undefined && version.repoContext === undefined) {
      versions.push(version);
      continue;
    }
    const parsed = IssueVersionSchema.safeParse(version);
    if (!parsed.success) return null;
    versions.push(parsed.data);
  }
  return {...session, versions};
}

export async function saveIssueSession(session: IssueSession): Promise<void> {
  if (navigator.locks) {
    await navigator.locks.request("issue-advisor-history", () => writeIssueSession(session));
  } else {
    await writeIssueSession(session);
  }
}

async function writeIssueSession(session: IssueSession): Promise<void> {
  const storageKey = `${SESSION_PREFIX}${session.issueSnapshot.key}`;
  const all = await chrome.storage.local.get(null);
  const timestamp = (value: unknown) => {
    const date = storedSession(value)?.versions.at(-1)?.createdAt;
    return typeof date === "string" ? date : "";
  };
  const ranked = Object.entries({ ...all, [storageKey]: session }).filter(([key]) => key.startsWith(SESSION_PREFIX))
    .sort(([, a], [, b]) => timestamp(b).localeCompare(timestamp(a))).map(([key]) => key);
  const excess = ranked.slice(40);
  if (!excess.includes(storageKey)) {
    try {
      await chrome.storage.local.set({ [storageKey]: session });
    } catch (error) {
      const others = ranked.filter(key => key !== storageKey);
      if (!/quota/i.test(String(error)) || !others.length) throw error;
      await chrome.storage.local.remove(others.slice(-Math.max(1, Math.ceil(others.length / 10))));
      await chrome.storage.local.set({ [storageKey]: session });
    }
  }
  if (excess.length) await chrome.storage.local.remove(excess);
}

export async function clearIssueSession(issueKey: string): Promise<void> {
  await chrome.storage.local.remove(`${SESSION_PREFIX}${issueKey}`);
}

export interface RecentIssueSummary {
  key: string;
  title: string;
  url: string;
  versionCount: number;
  updatedAt: string;
}

export async function listRecentIssueSessions(limit = 12): Promise<RecentIssueSummary[]> {
  const all = await chrome.storage.local.get(null);
  const items: RecentIssueSummary[] = [];
  for (const [storageKey, val] of Object.entries(all)) {
    if (!storageKey.startsWith(SESSION_PREFIX) || !val || typeof val !== "object") continue;
    const sess = storedSession(val);
    if (!sess || !sess.versions.length) {
      continue;
    }
    const latest = sess.versions[sess.versions.length - 1]!;
    items.push({
      key: sess.issueSnapshot.key,
      title: typeof sess.issueSnapshot.title === "string" ? sess.issueSnapshot.title : sess.issueSnapshot.key,
      url: typeof sess.issueSnapshot.url === "string" ? sess.issueSnapshot.url : "",
      versionCount: sess.versions.length,
      updatedAt: typeof latest.createdAt === "string" ? latest.createdAt : "",
    });
  }
  return items
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit);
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
