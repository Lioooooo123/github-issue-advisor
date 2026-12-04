import React, { useCallback, useEffect, useRef, useState } from "react";
import type { AgentProbeResponse, BridgeHealth } from "@issue-advisor/shared";
import {
  BridgeHttpError,
  fetchBridgeHealth,
  probeAgentOptions,
  updateSelectedAgent,
} from "../../utils/bridge-api.js";
import type { ExtensionSettings } from "../../utils/storage.js";
import { IconArrowLeft, IconCheck, IconExternalLink, IconShieldCheck, IconSync } from "./icons.js";

const agentDownloads = [
  { id: "codex-cli", label: "Codex CLI", url: "https://developers.openai.com/codex/cli/" },
  { id: "claude-cli", label: "Claude Code CLI", url: "https://code.claude.com/docs/en/setup" },
  { id: "opencode", label: "OpenCode CLI", url: "https://opencode.ai/docs/#cli" },
  { id: "devin", label: "Devin CLI", url: "https://devin.ai/cli" },
  { id: "gemini", label: "Gemini CLI", url: "https://geminicli.com/docs/get-started/installation/" },
  { id: "codex-acp", label: "Codex ACP 适配器", url: "https://github.com/agentclientprotocol/codex-acp#readme" },
  { id: "claude-agent-acp", label: "Claude Agent ACP 适配器", url: "https://github.com/agentclientprotocol/claude-agent-acp#readme" },
];

interface SettingsViewProps {
  settings: ExtensionSettings;
  health: BridgeHealth | null;
  onBack: () => void;
  onHealthRead: (actual: BridgeHealth) => void;
  onSaved: (nextSettings: ExtensionSettings, nextHealth: BridgeHealth) => void | Promise<void>;
}

function sameOptions(left: Record<string, string>, right: Record<string, string>) {
  return Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(([key, value]) => right[key] === value);
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  health,
  onBack,
  onHealthRead,
  onSaved,
}) => {
  const [bridgeUrl, setBridgeUrl] = useState(settings.bridgeUrl);
  const [token, setToken] = useState(settings.token);
  const [selectedAgentId, setSelectedAgentId] = useState(health?.selectedAgentId ?? "");
  const [reviewing, setReviewing] = useState(false);
  const [connectionOpen, setConnectionOpen] = useState(!health);
  const [checkingInstalls, setCheckingInstalls] = useState(false);
  const [installFeedback, setInstallFeedback] = useState("");
  const [testing, setTesting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "err"; text: string; field?: "url" | "token" } | null>(null);
  const [liveHealth, setLiveHealth] = useState<BridgeHealth | null>(health);

  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeData, setProbeData] = useState<AgentProbeResponse | null>(null);
  const [draftSessionOptions, setDraftSessionOptions] = useState<Record<string, string>>(
    health?.agentSessionOptions?.[health.selectedAgentId] ?? {},
  );

  const effectiveAgentId = selectedAgentId || liveHealth?.selectedAgentId || "";

  const probeSequence = useRef(0);
  const paired = bridgeUrl.trim().replace(/\/+$/, "") === settings.bridgeUrl && token.trim() === settings.token;

  const loadAgentOptions = useCallback(
    async (
      url: string,
      tok: string,
      agentId: string,
      forceRefresh = false,
    ) => {
      if (!agentId || !tok) return;
      const sequence = ++probeSequence.current;
      setProbeData(null);
      setProbing(true);
      setProbeError(null);
      try {
        const res = await probeAgentOptions(url, tok, agentId, forceRefresh);
        if (sequence !== probeSequence.current) return;
        setProbeData(res);
      } catch (err) {
        if (sequence !== probeSequence.current) return;
        setProbeData(null);
        setProbeError(err instanceof Error ? err.message : String(err));
      } finally {
        if (sequence === probeSequence.current) setProbing(false);
      }
    },
    [],
  );

  const activeAgent = liveHealth?.agents.find((agent) => agent.id === effectiveAgentId);

  const directCli = activeAgent?.transport === "cli";

  useEffect(() => {
    ++probeSequence.current;
    setProbeData(null);
    setProbeError(null);
    setProbing(false);
    if (!paired || !activeAgent?.available || !effectiveAgentId) return;
    void loadAgentOptions(
      settings.bridgeUrl,
      settings.token,
      effectiveAgentId,
      false,
    );
    return () => { ++probeSequence.current; };
  }, [paired, settings.bridgeUrl, settings.token, effectiveAgentId, activeAgent?.available, loadAgentOptions]);

  const savedOptions = liveHealth?.agentSessionOptions?.[effectiveAgentId] ?? {};
  const agentChanged = paired && !!liveHealth && (
    effectiveAgentId !== liveHealth.selectedAgentId || !sameOptions(savedOptions, draftSessionOptions)
  );
  const missingChoice = probeData?.options.find(option => {
    const value = draftSessionOptions[option.id];
    return value !== undefined && !option.options.some(choice => choice.value === value);
  });
  const cannotApply = agentChanged && (!activeAgent?.available || probing ||
    probeData?.agentId !== effectiveAgentId || (!directCli && !probeData?.readOnlyModes.length) || !!missingChoice);

  const checkInstalls = async () => {
    setCheckingInstalls(true);
    setInstallFeedback("");
    try {
      const actual = await fetchBridgeHealth(settings.bridgeUrl, settings.token);
      setLiveHealth(previous => previous && ({ ...previous, agents: actual.agents }));
      const count = actual.agents.filter(agent => agent.available).length;
      setInstallFeedback(count ? `检测到 ${count} 个可用 Agent，可在上方选择。` : "尚未检测到 Agent。请确认安装命令在 Bridge 的 PATH 中可用。");
    } catch {
      setInstallFeedback("检测失败。请确认 Bridge 已连接，再重新检测。");
    } finally {
      setCheckingInstalls(false);
    }
  };

  const handleTestAndSave = async () => {
    if (testing || checkingInstalls || cannotApply) return;
    if (agentChanged && !reviewing) {
      setReviewing(true);
      setStatusMsg(null);
      return;
    }
    setTesting(true);
    setStatusMsg(null);
    const cleanedUrl = (bridgeUrl.trim() || "http://127.0.0.1:4319").replace(/\/+$/, "");
    const cleanedToken = token.trim();

    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(cleanedUrl)) {
      setTesting(false);
      setConnectionOpen(true);
      setStatusMsg({
        kind: "err",
        field: "url",
        text: "Bridge 地址必须为 http://127.0.0.1:<端口>（不支持 localhost 或其他主机）",
      });
      return;
    }

    if (!cleanedToken) {
      setTesting(false);
      setConnectionOpen(true);
      setStatusMsg({ kind: "err", field: "token", text: "请输入配对 Token 后再测试连接。" });
      return;
    }

    let phase: "connect" | "update" | "verify" | "local" = "connect";
    try {
      let nextHealth = await fetchBridgeHealth(cleanedUrl, cleanedToken);
      if (agentChanged) {
        if (!nextHealth.agents.some(agent => agent.id === effectiveAgentId && agent.available)) {
          setStatusMsg({ kind: "err", text: "所选 Agent 已不可用。请选择其他 Agent 或检查本机安装。" });
          return;
        }
        phase = "update";
        await updateSelectedAgent(cleanedUrl, cleanedToken, effectiveAgentId, draftSessionOptions);
        phase = "verify";
        nextHealth = await fetchBridgeHealth(cleanedUrl, cleanedToken);
        setLiveHealth(nextHealth);
        onHealthRead(nextHealth);
        if (nextHealth.selectedAgentId !== effectiveAgentId ||
            !sameOptions(nextHealth.agentSessionOptions?.[effectiveAgentId] ?? {}, draftSessionOptions)) {
          setStatusMsg({ kind: "err", text: "Bridge 返回的配置与所选配置不一致。请重新核对后再保存。" });
          return;
        }
      }
      phase = "local";
      await onSaved({ ...settings, bridgeUrl: cleanedUrl, token: cleanedToken }, nextHealth);
      setSelectedAgentId(nextHealth.selectedAgentId);
      setLiveHealth(nextHealth);
      setDraftSessionOptions(nextHealth.agentSessionOptions?.[nextHealth.selectedAgentId] ?? {});
      setStatusMsg({ kind: "ok", text: agentChanged
        ? `已核对并保存。下次分析使用 ${activeAgent?.label ?? effectiveAgentId}。`
        : `连接成功 · ${nextHealth.selectedAgentId}` });
    } catch (err) {
      if (err instanceof BridgeHttpError && err.status === 401) {
        setConnectionOpen(true);
        setStatusMsg({ kind: "err", field: "token", text: "Token 验证失败。请从 ~/.issue-advisor/token 重新复制后再试。" });
      } else if (err instanceof BridgeHttpError && err.status === 403) {
        setStatusMsg({ kind: "err", text: "请求被 Bridge 安全校验拒绝（检查 Host/扩展 ID）" });
      } else if (phase !== "connect") {
        const message = phase === "update" ? "配置更新失败，请重试"
          : phase === "verify" ? "配置已提交，暂时无法核对，请重试"
          : "扩展未能保存本地设置，请重试";
        setStatusMsg({ kind: "err", text: message + "。" + (err instanceof Error ? err.message : "") });
      } else {
        setStatusMsg({
          kind: "err",
          text: `无法连接到 ${cleanedUrl}，请确认本地 Bridge 已启动。`,
        });
      }
    } finally {
      setTesting(false);
      setReviewing(false);
    }
  };

  return (
    <div className="main-scroll">
      <div className="section-header">
        <button className="btn btn-xs" type="button" disabled={testing} onClick={onBack}>
          <IconArrowLeft size={12} /> 返回分析
        </button>
        <span className="section-title">分析设置</span>
      </div>

      <form className="card settings-form"
        onChange={() => { setStatusMsg(null); setReviewing(false); }}
        onSubmit={(event) => {
          event.preventDefault();
          if (!testing) void handleTestAndSave();
        }}
      >
        <div className="field">
          <label htmlFor="agent-select">默认分析 Agent</label>
          <select
            id="agent-select"
            aria-describedby={paired && activeAgent ? "agent-help" : undefined}
            value={effectiveAgentId}
            onChange={(e) => {
              const nextId = e.target.value;
              setSelectedAgentId(nextId);
              setDraftSessionOptions(liveHealth?.agentSessionOptions?.[nextId] ?? {});
            }}
            disabled={!liveHealth || !paired || testing}
          >
            {!liveHealth || !paired ? (
              <option value="">请先测试连接获取本机 Agent 列表</option>
            ) : (
              (["cli", "acp"] as const).map(transport => {
                const agents = liveHealth.agents.filter(a => (a.transport ?? "acp") === transport);
                return agents.length > 0 && (
                  <optgroup key={transport} label={transport === "cli" ? "CLI 直连" : "ACP 协议"}>
                    {agents.map(a => (
                      <option key={a.id} value={a.id} disabled={!a.available}>
                        {a.label} {a.available ? (a.transport === "cli" ? "" : a.readOnlyVerified ? "· 只读已验证" : "· 未验证") : "· 未安装"}
                      </option>
                    ))}
                  </optgroup>
                );
              })
            )}
          </select>
          {paired && activeAgent && (
            <span id="agent-help" className="field-hint" style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <IconShieldCheck size={12} />
              {activeAgent.readOnlyNote}
            </span>
          )}
        </div>

        <details className="settings-connection">
          <summary>下载 ACP / CLI</summary>
          <div className="settings-form">
            <span className="field-hint">打开官方安装页，按本机系统安装 CLI 或适配器。</span>
            {agentDownloads.map(({ id, label, url }) => {
              const agent = paired && liveHealth?.agents.find(item => (item.presetId ?? item.id) === id);
              return (
                <div className="section-header" key={id} style={{ marginBottom: 0 }}>
                  <a href={url} target="_blank" rel="noopener noreferrer">
                    {label} <IconExternalLink size={11} />
                  </a>
                  <span className="field-hint">{agent ? (agent.available ? "已安装" : "未检测到") : "待检测"}</span>
                </div>
              );
            })}
            {paired && liveHealth && (
              <div>
                <button type="button" className="btn btn-xs" disabled={checkingInstalls || testing}
                  onClick={() => void checkInstalls()}>
                  <IconSync size={11} /> {checkingInstalls ? "正在检测…" : "安装后重新检测"}
                </button>
                <div role="status" className="field-hint">{installFeedback}</div>
              </div>
            )}
          </div>
        </details>

        {paired && liveHealth && activeAgent?.available && (
          <div className="acp-options-box">
            <div className="section-header" style={{ marginBottom: 4 }}>
              <span className="section-title">
                {directCli ? "CLI 运行环境" : "模型与运行参数"}
              </span>
              <button
                type="button"
                className="btn btn-xs"
                disabled={probing || testing}
                onClick={() => {
                  setReviewing(false);
                  void loadAgentOptions(
                    settings.bridgeUrl,
                    settings.token,
                    effectiveAgentId,
                    true,
                  );
                }}
              >
                <IconSync size={11} /> {probing ? "读取中…" : probeError ? "重试探测" : directCli ? "重新检测" : "刷新参数"}
              </button>
            </div>

            {probing && !probeData && (
              <span className="field-hint">{directCli ? "正在检测本机 CLI 运行参数…" : `正在向 ${activeAgent.label} 探测可用模型与性能选项…`}</span>
            )}

            {probeError && (
              <span className="settings-error" role="alert">
                无法读取 {activeAgent.label} 的运行参数。请重试探测或选择其他 Agent。<br />{probeError}
              </span>
            )}

            {probeData && !directCli && probeData.readOnlyModes.length === 0 && (
              <span className="settings-error" role="alert">该 Agent 未提供只读模式，无法用于分析。请选择其他 Agent。</span>
            )}
            {missingChoice && (
              <span id="acp-option-error" className="settings-error" role="alert">{missingChoice.name} 的原选项已不可用，请重新选择。</span>
            )}
            {probeData && probeData.options.length === 0 && (
              <span className="field-hint">{directCli ? "已检测到所需 CLI 参数。" : "该 Agent 未暴露可调整的会话参数，将使用默认配置。"}</span>
            )}

            {probeData && probeData.options.length > 0 && (
              <div className="settings-form" style={{ gap: 8 }}>
                {probeData.options.map((opt) => {
                  const currentSelected = draftSessionOptions[opt.id] ?? opt.currentValue;
                  return (
                    <div key={opt.id} className="field">
                      <label htmlFor={`acp-opt-${opt.id}`}>{opt.name}</label>
                      <select
                        id={`acp-opt-${opt.id}`}
                        disabled={testing}
                        aria-invalid={missingChoice?.id === opt.id || undefined}
                        aria-describedby={missingChoice?.id === opt.id ? "acp-option-error" : undefined}
                        value={currentSelected}
                        onChange={(e) =>
                          setDraftSessionOptions((prev) => ({
                            ...prev,
                            [opt.id]: e.target.value,
                          }))
                        }
                      >
                        {missingChoice?.id === opt.id && <option value={currentSelected} disabled>原选项已不可用</option>}
                        {opt.options.map((choice) => (
                          <option key={choice.value} value={choice.value}>
                            {choice.name}
                            {choice.value === opt.currentValue ? "（默认）" : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })}
                <span className="field-hint">
                  可用的只读模式：{probeData.readOnlyModes.join(" / ") || "未提供，分析前请切换 Agent"}
                </span>
              </div>
            )}
          </div>
        )}

        <details className="settings-connection" open={connectionOpen} onToggle={event => setConnectionOpen(event.currentTarget.open)}>
          <summary>Bridge 连接设置</summary>
          <div className="settings-form">
            <div className="field">
              <label htmlFor="bridge-url">Bridge 地址</label>
              <input
                id="bridge-url"
                aria-invalid={statusMsg?.field === "url" || undefined}
                aria-describedby={statusMsg?.field === "url" ? "bridge-url-error" : "bridge-url-hint"}
                readOnly={testing}
                type="text"
                value={bridgeUrl}
                onChange={(e) => setBridgeUrl(e.target.value)}
                placeholder="http://127.0.0.1:4319"
              />
              {statusMsg?.field === "url" ? (
                <span id="bridge-url-error" className="field-hint" role="alert" style={{ color: "var(--danger-fg)" }}>
                  {statusMsg.text}
                </span>
              ) : (
                <span id="bridge-url-hint" className="field-hint">仅允许连接本机 127.0.0.1</span>
              )}
            </div>

            <div className="field">
              <label htmlFor="bridge-token">配对 Token</label>
              <input
                id="bridge-token"
                aria-invalid={statusMsg?.field === "token" || undefined}
                aria-describedby={statusMsg?.field === "token" ? "bridge-token-error" : "bridge-token-hint"}
                readOnly={testing}
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="粘贴终端打印或 ~/.issue-advisor/token 中的 Token"
              />
              {statusMsg?.field === "token" ? (
                <span id="bridge-token-error" className="field-hint" role="alert" style={{ color: "var(--danger-fg)" }}>
                  {statusMsg.text}
                </span>
              ) : (
                <span id="bridge-token-hint" className="field-hint">首次启动 Bridge 会在终端打印并保存到 ~/.issue-advisor/token</span>
              )}
            </div>
          </div>
        </details>

        {reviewing && agentChanged && (
          <section className="settings-review" aria-label="待确认的设置" aria-live="polite">
            <strong>确认下次分析使用的配置</strong>
            <div>默认 Agent：{effectiveAgentId !== liveHealth?.selectedAgentId && (
              <>{liveHealth?.agents.find(agent => agent.id === liveHealth.selectedAgentId)?.label ?? liveHealth?.selectedAgentId} → </>
            )}{activeAgent?.label}</div>
            {probeData?.options.map(option => {
              const value = draftSessionOptions[option.id] ?? option.currentValue;
              const previous = savedOptions[option.id] ?? option.currentValue;
              const label = (id: string) => option.options.find(choice => choice.value === id)?.name ?? id;
              return <div key={option.id}>{option.name}：{previous !== value && <>{label(previous)} → </>}{label(value)}</div>;
            })}
          </section>
        )}

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            className="btn btn-primary"
            type="submit"
            disabled={testing || checkingInstalls || cannotApply}
          >
            <IconCheck size={12} /> {testing ? "正在核对…" : reviewing ? "确认应用" : agentChanged ? "核对变更" : "测试并保存"}
          </button>
          {reviewing && !testing && <button type="button" className="btn" onClick={() => setReviewing(false)}>继续编辑</button>}
        </div>

        {statusMsg && !statusMsg.field && (
          <div
            role={statusMsg.kind === "ok" ? "status" : "alert"}
            style={{
              fontSize: 12,
              color: statusMsg.kind === "ok" ? "var(--success-fg)" : "var(--danger-fg)",
              display: "flex",
              alignItems: "center",
              gap: 5,
            }}
          >
            {statusMsg.kind === "ok" && <IconCheck size={12} />}
            <span>{statusMsg.text}</span>
          </div>
        )}
      </form>

      {liveHealth && (
        <details className="card settings-connection">
          <summary>本地仓库与 GitHub CLI</summary>
          <div className="settings-form">
            <div className="field-hint">
              为防止浏览器侧修改本机命令与路径，请在本地编辑配置文件：
            </div>
            <div className="code-box">{liveHealth.configPath}</div>

            <div className="field">
              <label>GitHub CLI (gh) 状态</label>
              <span className="field-hint">
                {liveHealth.ghAvailable
                  ? "已登录（优先使用 gh 拉取完整 Issue 正文、评论及私有仓库）"
                  : "未检测到登录状态（将回退 GitHub REST API / 页面 DOM 提取）"}
              </span>
            </div>

            <div className="field">
              <label>扫描根目录 (scanRoots)</label>
              {liveHealth.scanRoots.length === 0 ? (
                <span className="field-hint">
                  未配置扫描目录（默认会自动探测 ~/dev、~/repos、~/workspace、~/Projects 等常见目录，也可手动在 config.json 中添加，支持 ~ 路径）
                </span>
              ) : (
                <div className="code-box">{liveHealth.scanRoots.join("\n")}</div>
              )}
            </div>

            <div className="field">
              <label>手动仓库映射 (repoOverrides)</label>
              {Object.keys(liveHealth.repoOverrides).length === 0 ? (
                <span className="field-hint">暂无手动映射</span>
              ) : (
                <div className="code-box">
                  {Object.entries(liveHealth.repoOverrides)
                    .map(([k, v]) => `${k} -> ${v}`)
                    .join("\n")}
                </div>
              )}
            </div>
          </div>
        </details>
      )}
    </div>
  );
};
