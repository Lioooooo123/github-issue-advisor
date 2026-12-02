import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  DEFAULT_BRIDGE_PORT,
  type AgentPresetInfo,
} from "@issue-advisor/shared";

const execFileAsync = promisify(execFile);

export interface AgentRuntimeSpec {
  id: string;
  label: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  readOnlyModeCandidates: string[];
  readOnlyVerified: boolean;
  readOnlyNote: string;
}

export interface CustomAgentConfig {
  label: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  readOnlyModeCandidates?: string[];
}

export interface BridgeConfigFile {
  port: number;
  selectedAgentId: string;
  scanRoots: string[];
  repoOverrides: Record<string, string>;
  customAgents: Record<string, CustomAgentConfig>;
  initialTimeoutMs: number;
  followUpTimeoutMs: number;
}

export function getAdvisorHomeDir(): string {
  return process.env.ISSUE_ADVISOR_HOME || path.join(os.homedir(), ".issue-advisor");
}

export function getConfigPath(): string {
  return path.join(getAdvisorHomeDir(), "config.json");
}

export function getTokenPath(): string {
  return path.join(getAdvisorHomeDir(), "token");
}

export function getReposCacheDir(): string {
  return path.join(getAdvisorHomeDir(), "repos");
}

export function getSnapshotsDir(): string {
  return path.join(getAdvisorHomeDir(), "snapshots");
}

export function getEmptyCwdDir(): string {
  return path.join(getAdvisorHomeDir(), "empty-cwd");
}

export function getBuiltinAgentSpecs(): AgentRuntimeSpec[] {
  return [
    {
      id: "opencode",
      label: "OpenCode (ACP)",
      command: "opencode",
      args: ["acp"],
      env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          permission: {
            bash: "deny",
            edit: "deny",
            webfetch: "deny",
          },
        }),
      },
      readOnlyModeCandidates: ["plan", "explore"],
      readOnlyVerified: true,
      readOnlyNote: "已验证：切入 plan 模式 + OPENCODE_CONFIG_CONTENT 禁用 bash/edit/webfetch",
    },
    {
      id: "devin",
      label: "Devin CLI (ACP)",
      command: "devin",
      args: ["acp"],
      readOnlyModeCandidates: ["ask", "plan"],
      readOnlyVerified: true,
      readOnlyNote: "已验证：切入 ask 模式（仅回答问题不改代码）+ 快照隔离",
    },
    {
      id: "codex-acp",
      label: "Codex (ACP)",
      command: "codex-acp",
      args: [],
      env: {
        INITIAL_AGENT_MODE: "read-only",
      },
      readOnlyModeCandidates: ["read-only"],
      readOnlyVerified: true,
      readOnlyNote: "已验证：read-only OS 级沙箱模式",
    },
    {
      id: "claude-agent-acp",
      label: "Claude Code (ACP)",
      command: "claude-agent-acp",
      args: [],
      readOnlyModeCandidates: ["plan"],
      readOnlyVerified: true,
      readOnlyNote: "已验证：切入 plan 模式 + 隔离快照",
    },
  ];
}

export async function isCommandAvailable(cmd: string): Promise<boolean> {
  if (path.isAbsolute(cmd)) {
    try {
      await fs.access(cmd, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  try {
    await execFileAsync("which", [cmd], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export async function ensureBaseDirs(): Promise<void> {
  const home = getAdvisorHomeDir();
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  await fs.mkdir(getReposCacheDir(), { recursive: true, mode: 0o700 });
  await fs.mkdir(getSnapshotsDir(), { recursive: true, mode: 0o700 });
  await fs.mkdir(getEmptyCwdDir(), { recursive: true, mode: 0o700 });
}

export async function loadOrCreateToken(): Promise<{ token: string; created: boolean }> {
  await ensureBaseDirs();
  const tokenPath = getTokenPath();
  try {
    const existing = (await fs.readFile(tokenPath, "utf8")).trim();
    if (existing.length >= 32) {
      return { token: existing, created: false };
    }
  } catch {
    // create new token below
  }
  const token = crypto.randomBytes(32).toString("hex");
  await fs.writeFile(tokenPath, `${token}\n`, { mode: 0o600 });
  await fs.chmod(tokenPath, 0o600);
  return { token, created: true };
}

function defaultScanRoots(): string[] {
  const home = os.homedir();
  return [
    path.join(home, "workspace"),
    path.join(home, "Workspace"),
    path.join(home, "Projects"),
    path.join(home, "projects"),
    path.join(home, "code"),
    path.join(home, "Code"),
  ];
}

async function detectExistingDefaultRoots(): Promise<string[]> {
  const found: string[] = [];
  for (const dir of defaultScanRoots()) {
    try {
      const stat = await fs.stat(dir);
      if (stat.isDirectory()) found.push(dir);
    } catch {
      // skip missing
    }
  }
  return found;
}

export async function loadOrCreateConfig(): Promise<BridgeConfigFile> {
  await ensureBaseDirs();
  const configPath = getConfigPath();
  try {
    const raw = await fs.readFile(configPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<BridgeConfigFile>;
    const portEnv = process.env.ISSUE_ADVISOR_PORT
      ? Number.parseInt(process.env.ISSUE_ADVISOR_PORT, 10)
      : undefined;
    return {
      port: portEnv && Number.isFinite(portEnv) ? portEnv : (parsed.port ?? DEFAULT_BRIDGE_PORT),
      selectedAgentId: parsed.selectedAgentId ?? "opencode",
      scanRoots: Array.isArray(parsed.scanRoots) ? parsed.scanRoots : [],
      repoOverrides:
        parsed.repoOverrides && typeof parsed.repoOverrides === "object"
          ? parsed.repoOverrides
          : {},
      customAgents:
        parsed.customAgents && typeof parsed.customAgents === "object"
          ? parsed.customAgents
          : {},
      initialTimeoutMs:
        typeof parsed.initialTimeoutMs === "number" ? parsed.initialTimeoutMs : 300_000,
      followUpTimeoutMs:
        typeof parsed.followUpTimeoutMs === "number" ? parsed.followUpTimeoutMs : 180_000,
    };
  } catch {
    const specs = getBuiltinAgentSpecs();
    let defaultAgent = "opencode";
    for (const spec of specs) {
      if (await isCommandAvailable(spec.command)) {
        defaultAgent = spec.id;
        break;
      }
    }
    const portEnv = process.env.ISSUE_ADVISOR_PORT
      ? Number.parseInt(process.env.ISSUE_ADVISOR_PORT, 10)
      : undefined;
    const config: BridgeConfigFile = {
      port: portEnv && Number.isFinite(portEnv) ? portEnv : DEFAULT_BRIDGE_PORT,
      selectedAgentId: defaultAgent,
      scanRoots: await detectExistingDefaultRoots(),
      repoOverrides: {},
      customAgents: {},
      initialTimeoutMs: 300_000,
      followUpTimeoutMs: 180_000,
    };
    await saveConfig(config);
    return config;
  }
}

export async function saveConfig(config: BridgeConfigFile): Promise<void> {
  await ensureBaseDirs();
  await fs.writeFile(getConfigPath(), `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600,
  });
}

export function getAllAgentSpecs(config: BridgeConfigFile): AgentRuntimeSpec[] {
  const builtins = getBuiltinAgentSpecs();
  const customs: AgentRuntimeSpec[] = Object.entries(config.customAgents ?? {}).map(
    ([id, custom]) => ({
      id,
      label: `${custom.label} (自定义 · 未验证)`,
      command: custom.command,
      args: custom.args ?? [],
      env: custom.env,
      readOnlyModeCandidates: custom.readOnlyModeCandidates ?? ["read-only", "plan", "ask"],
      readOnlyVerified: false,
      readOnlyNote: "自定义 Agent，未经只读模式验证，建议谨慎启用",
    }),
  );
  return [...builtins, ...customs];
}

export async function probeAvailableAgents(
  config: BridgeConfigFile,
): Promise<AgentPresetInfo[]> {
  const specs = getAllAgentSpecs(config);
  const results = await Promise.all(
    specs.map(async (spec) => ({
      id: spec.id,
      label: spec.label,
      available: await isCommandAvailable(spec.command),
      readOnlyVerified: spec.readOnlyVerified,
      readOnlyNote: spec.readOnlyNote,
      commandPreview: [spec.command, ...spec.args].join(" "),
    })),
  );
  return results;
}
