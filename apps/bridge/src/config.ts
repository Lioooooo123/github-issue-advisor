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
  presetId?: string;
  transport: "cli" | "acp";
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
  agentSessionOptions?: Record<string, Record<string, string>>;
  scanRoots: string[];
  repoOverrides: Record<string, string>;
  customAgents: Record<string, CustomAgentConfig>;
  initialTimeoutMs: number;
  followUpTimeoutMs: number;
}

export function getAdvisorHomeDir(): string {
  return process.env.ISSUE_ADVISOR_HOME || path.join(os.homedir(), ".issue-advisor");
}

export function getLogsDir(): string {
  return path.join(getAdvisorHomeDir(), "logs");
}

export function getLogPath(): string {
  return path.join(getLogsDir(), "bridge.jsonl");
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
      transport: "acp",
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
      transport: "acp",
      id: "devin",
      label: "Devin CLI (ACP)",
      command: "devin",
      args: ["acp"],
      readOnlyModeCandidates: ["ask", "plan"],
      readOnlyVerified: true,
      readOnlyNote: "已验证：切入 ask 模式（仅回答问题不改代码）+ 快照隔离",
    },
    {
      transport: "acp",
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
      transport: "acp",
      id: "claude-agent-acp",
      label: "Claude Code (ACP)",
      command: "claude-agent-acp",
      args: [],
      readOnlyModeCandidates: ["plan"],
      readOnlyVerified: true,
      readOnlyNote: "已验证：切入 plan 模式 + 隔离快照",
    },
    {
      transport: "acp",
      id: "gemini",
      label: "Gemini CLI (ACP)",
      command: "gemini",
      args: ["--acp", "--approval-mode=plan"],
      readOnlyModeCandidates: ["plan"],
      readOnlyVerified: false,
      readOnlyNote: "启动后核对 Gemini CLI 的 plan 只读模式。",
    },
    {
      transport: "cli",
      id: "codex-cli",
      presetId: "codex-cli",
      label: "Codex（CLI 直连）",
      command: "codex",
      args: [
        "exec", "--strict-config", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--ephemeral",
        "-c", 'approval_policy="never"',
        "-c", 'default_permissions="issue_advisor"',
        "-c", 'permissions.issue_advisor.filesystem={":workspace_roots"="read"}',
        "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0", "-c", "skills.include_instructions=false",
        "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "view_image",
        "--disable", "image_generation", "--disable", "apps", "--disable", "plugins", "--disable", "hooks",
        "--disable", "multi_agent", "--disable", "computer_use", "--disable", "memories", "-",
      ],
      readOnlyModeCandidates: [],
      readOnlyVerified: true,
      readOnlyNote: "使用本机 Codex 登录。每轮在只读空目录中分析 Bridge 提供的内容。",
    },
    {
      transport: "cli",
      id: "claude-cli",
      label: "Claude Code（CLI 直连）",
      command: "claude",
      args: ["-p", "--safe-mode", "--strict-mcp-config", "--tools", "", "--disallowedTools", "mcp__*",
        "--disable-slash-commands", "--no-session-persistence", "--output-format", "text"],
      readOnlyModeCandidates: [],
      readOnlyVerified: true,
      readOnlyNote: "使用本机 Claude 登录。每轮独立运行，仅读取 Bridge 提供的 Issue 和代码片段。",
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

async function atomicWrite(file: string, contents: string): Promise<void> {
  const temp = file + "." + crypto.randomUUID() + ".tmp";
  try {
    await fs.writeFile(temp, contents, { mode: 0o600, flag: "wx" });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

export async function loadOrCreateToken(): Promise<{ token: string; created: boolean }> {
  await ensureBaseDirs();
  const tokenPath = getTokenPath();
  try {
    const existing = (await fs.readFile(tokenPath, "utf8")).trim();
    if (existing.length >= 32) {
      return { token: existing, created: false };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const token = crypto.randomBytes(32).toString("hex");
  await atomicWrite(tokenPath, `${token}\n`);
  return { token, created: true };
}

export function expandHomePath(rawPath: string, homeDir: string = os.homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function defaultScanRoots(homeDir: string = os.homedir()): string[] {
  return [
    path.join(homeDir, "workspace"),
    path.join(homeDir, "Workspace"),
    path.join(homeDir, "Projects"),
    path.join(homeDir, "projects"),
    path.join(homeDir, "code"),
    path.join(homeDir, "Code"),
    path.join(homeDir, "dev"),
    path.join(homeDir, "Dev"),
    path.join(homeDir, "repos"),
    path.join(homeDir, "Repos"),
    path.join(homeDir, "Developer"),
    path.join(homeDir, "Documents", "GitHub"),
    path.join(homeDir, "src"),
    path.join(homeDir, "git"),
  ];
}

export async function detectExistingDefaultRoots(
  homeDir: string = os.homedir(),
): Promise<string[]> {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const dir of defaultScanRoots(homeDir)) {
    try {
      const stat = await fs.stat(dir);
      if (!stat.isDirectory()) continue;
      const real = await fs.realpath(dir).catch(() => dir);
      if (seen.has(real)) continue;
      seen.add(real);
      found.push(dir);
    } catch {
      // skip missing
    }
  }
  return found;
}

export async function loadOrCreateConfig(): Promise<BridgeConfigFile> {
  return (await readConfigFile()).effective;
}

export async function readConfigFile(): Promise<{ stored: Partial<BridgeConfigFile>; effective: BridgeConfigFile }> {
  await ensureBaseDirs();
  const configPath = getConfigPath();
  let raw: string;
  try {
    raw = await fs.readFile(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("读取配置失败 " + configPath, { cause: error });
    }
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
      agentSessionOptions: {},
      scanRoots: await detectExistingDefaultRoots(),
      repoOverrides: {},
      customAgents: {},
      initialTimeoutMs: 300_000,
      followUpTimeoutMs: 180_000,
    };
    await saveConfig(config);
    return {stored: config, effective: config};
  }
  try {
    const parsed = JSON.parse(raw) as Partial<BridgeConfigFile>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected an object");
    const portEnv = process.env.ISSUE_ADVISOR_PORT
      ? Number.parseInt(process.env.ISSUE_ADVISOR_PORT, 10)
      : undefined;
    const rawScanRoots = Array.isArray(parsed.scanRoots)
      ? parsed.scanRoots.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : await detectExistingDefaultRoots();
    const expandedOverrides: Record<string, string> = {};
    if (parsed.repoOverrides && typeof parsed.repoOverrides === "object") {
      for (const [slug, targetPath] of Object.entries(parsed.repoOverrides)) {
        if (typeof targetPath === "string" && targetPath.trim()) {
          expandedOverrides[slug] = expandHomePath(targetPath);
        }
      }
    }
    const sanitizedSessionOptions: Record<string, Record<string, string>> = {};
    if (parsed.agentSessionOptions && typeof parsed.agentSessionOptions === "object") {
      for (const [agentKey, rawMap] of Object.entries(parsed.agentSessionOptions)) {
        if (!rawMap || typeof rawMap !== "object") continue;
        const cleanMap: Record<string, string> = {};
        for (const [optKey, optVal] of Object.entries(rawMap)) {
          if (optKey.toLowerCase() === "mode") continue;
          if (typeof optVal === "string" && optVal.trim()) {
            cleanMap[optKey] = optVal.trim();
          }
        }
        if (Object.keys(cleanMap).length > 0) {
          sanitizedSessionOptions[agentKey] = cleanMap;
        }
      }
    }
    const effective = {
      port: portEnv && Number.isFinite(portEnv) ? portEnv : (parsed.port ?? DEFAULT_BRIDGE_PORT),
      selectedAgentId: parsed.selectedAgentId ?? "opencode",
      agentSessionOptions: sanitizedSessionOptions,
      scanRoots: rawScanRoots.map((p) => expandHomePath(p)),
      repoOverrides: expandedOverrides,
      customAgents:
        parsed.customAgents && typeof parsed.customAgents === "object"
          ? parsed.customAgents
          : {},
      initialTimeoutMs:
        typeof parsed.initialTimeoutMs === "number" ? parsed.initialTimeoutMs : 300_000,
      followUpTimeoutMs:
        typeof parsed.followUpTimeoutMs === "number" ? parsed.followUpTimeoutMs : 180_000,
    };
    return {stored: parsed, effective};
  } catch (error) {
    throw new Error("配置文件无效 " + configPath, { cause: error });
  }
}

export async function saveConfig(config: Partial<BridgeConfigFile>): Promise<void> {
  await ensureBaseDirs();
  await atomicWrite(getConfigPath(), `${JSON.stringify(config, null, 2)}\n`);
}

export function getAllAgentSpecs(config: BridgeConfigFile): AgentRuntimeSpec[] {
  const builtins = getBuiltinAgentSpecs();
  const customs: AgentRuntimeSpec[] = Object.entries(config.customAgents ?? {}).map(
    ([id, custom]) => ({
      transport: "acp",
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
  // Preserve old selected IDs and session options when introducing a new preset.
  for (const preset of builtins) {
    if (!preset.presetId) continue;
    while (customs.some(custom => custom.id === preset.id)) preset.id = "builtin:" + preset.id;
  }
  const used = new Set(builtins.map(preset => preset.id));
  return [...builtins, ...customs.filter(custom => !used.has(custom.id))];
}

export async function probeAvailableAgents(
  config: BridgeConfigFile,
): Promise<AgentPresetInfo[]> {
  const specs = getAllAgentSpecs(config);
  const results = await Promise.all(
    specs.map(async (spec) => ({
      id: spec.id,
      label: spec.label,
      presetId: spec.presetId,
      transport: spec.transport,
      available: await isCommandAvailable(spec.command),
      readOnlyVerified: spec.readOnlyVerified,
      readOnlyNote: spec.readOnlyNote,
      commandPreview: [spec.command, ...spec.args].join(" "),
    })),
  );
  return results;
}
