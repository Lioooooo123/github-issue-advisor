import React, { useCallback, useEffect, useRef, useState } from "react";
import { isCliModelId, type AgentProbeResponse, type BridgeHealth } from "@issue-advisor/shared";
import {
  BridgeHttpError,
  fetchBridgeHealth,
  probeAgentOptions,
  updateSelectedAgent,
} from "../../utils/bridge-api.js";
import type { ExtensionSettings } from "../../utils/storage.js";
import { formatAgentLabel as displayName, getSelectedAgentName } from "./session-state.js";
import { IconArrowLeft, IconCheck, IconExternalLink, IconShieldCheck, IconChevronRight, IconRepo, IconGear, IconSync } from "./icons.js";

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
  onBusyChange?: (busy: boolean) => void;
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
  onBusyChange,
}) => {
  const [bridgeUrl, setBridgeUrl] = useState(settings.bridgeUrl);
  const [token, setToken] = useState(settings.token);
  const [selectedAgentId, setSelectedAgentId] = useState(health?.selectedAgentId ?? "");
  const [reviewing, setReviewing] = useState(false);
  const [connectionOpen, setConnectionOpen] = useState(!health);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const [checking, setChecking] = useState<"install" | "config" | null>(null);
  const [configFeedback, setConfigFeedback] = useState("");
  const [installFeedback, setInstallFeedback] = useState("");
  const [connectionFailed, setConnectionFailed] = useState(false);
  const [testing, setTesting] = useState(false);
  useEffect(() => {
    onBusyChange?.(testing);
    return () => onBusyChange?.(false);
  }, [testing, onBusyChange]);
  const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "err"; text: string; field?: "url" | "token" } | null>(null);
  const [liveHealth, setLiveHealth] = useState<BridgeHealth | null>(health);

  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeData, setProbeData] = useState<AgentProbeResponse | null>(null);
  const [draftSessionOptions, setDraftSessionOptions] = useState<Record<string, string>>(
    health?.agentSessionOptions?.[health.selectedAgentId] ?? {},
  );

  const otherAgentDrafts = useRef(new Map<string, Record<string, string>>());
  const lastEditedControl = useRef<HTMLElement | null>(null);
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

  const currentAgent = liveHealth?.agents.find(agent => agent.id === liveHealth.selectedAgentId);
  const availableAgents = liveHealth?.agents.filter(agent => agent.available) ?? [];
  const downloadsRef = useRef<HTMLDetailsElement>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const tokenRef = useRef<HTMLInputElement>(null);
  const reviewRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (statusMsg?.field) (statusMsg.field === "url" ? urlRef : tokenRef).current?.focus();
  }, [statusMsg]);
  useEffect(() => {
    if (reviewing) reviewRef.current?.focus();
  }, [reviewing]);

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
  const cliModels = directCli && probeData?.agentId === effectiveAgentId ? probeData.cliModelSuggestions : undefined;
  const unsupportedSavedModel = directCli && probeData?.agentId === effectiveAgentId && cliModels === undefined && !!savedOptions.model;
  const cliModel = draftSessionOptions.model ?? "";
  const unlistedDraft = !!cliModels && !!cliModel && cliModel !== savedOptions.model && !cliModels.includes(cliModel);
  const invalidModel = !!cliModels && !!cliModel && (!isCliModelId(cliModel) || unlistedDraft);
  const cannotApply = agentChanged && (!activeAgent?.available || probing ||
    probeData?.agentId !== effectiveAgentId || (!directCli && !probeData?.readOnlyModes.length) || !!missingChoice || invalidModel || (unsupportedSavedModel && !!cliModel));

  const pendingAgentName = activeAgent ? displayName(activeAgent.label) : effectiveAgentId;
  const pendingSummary = directCli ? `${pendingAgentName} · ${cliModel || "CLI 默认"}` : pendingAgentName;

  function selectAgent(id: string) {
    const drafts = otherAgentDrafts.current;
    if (!sameOptions(savedOptions, draftSessionOptions)) drafts.set(effectiveAgentId, draftSessionOptions);
    const next = drafts.get(id) ?? liveHealth?.agentSessionOptions?.[id] ?? {};
    drafts.delete(id);
    setDraftSessionOptions(next);
    setSelectedAgentId(id);
  }

  const upToDate = !!liveHealth && !connectionFailed && paired && !agentChanged && !connectionOpen && statusMsg?.kind !== "err";

  const refreshHealth = async (section: "install" | "config") => {
    const setFeedback = section === "install" ? setInstallFeedback : setConfigFeedback;
    setChecking(section);
    setFeedback("");
    try {
      const actual = await fetchBridgeHealth(settings.bridgeUrl, settings.token);
      if (!mountedRef.current) return;
      setConnectionFailed(false);
      setLiveHealth(actual);
      onHealthRead(actual);
      const count = actual.agents.filter(agent => agent.available).length;
      if (section === "config") setFeedback(`已刷新配置 · ${count} 个可用 Agent`);
      else setFeedback(count ? `检测到 ${count} 个可用 Agent，可在上方选择。` : "尚未检测到 Agent。请确认安装命令在 Bridge 的 PATH 中可用。");
    } catch {
      if (mountedRef.current) setFeedback("检测失败。请确认 Bridge 已连接，再重新检测。");
    } finally {
      if (mountedRef.current) setChecking(null);
    }
  };

  const handleTestAndSave = async () => {
    if (testing || checking !== null || cannotApply) return;
    if (upToDate) return;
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
      if (!mountedRef.current) return;
      setConnectionFailed(false);
      if (agentChanged) {
        if (!nextHealth.agents.some(agent => agent.id === effectiveAgentId && agent.available)) {
          setStatusMsg({ kind: "err", text: "所选 Agent 已不可用。请选择其他 Agent 或检查本机安装。" });
          return;
        }
        phase = "update";
        await updateSelectedAgent(cleanedUrl, cleanedToken, effectiveAgentId, draftSessionOptions);
        if (!mountedRef.current) return;
        phase = "verify";
        nextHealth = await fetchBridgeHealth(cleanedUrl, cleanedToken);
        if (!mountedRef.current) return;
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
      if (!mountedRef.current) return;
      if (!paired) otherAgentDrafts.current.clear();
      setConnectionOpen(false);
      setSelectedAgentId(nextHealth.selectedAgentId);
      setLiveHealth(nextHealth);
      setDraftSessionOptions(nextHealth.agentSessionOptions?.[nextHealth.selectedAgentId] ?? {});
      setStatusMsg({ kind: "ok", text: agentChanged
        ? `已核对并保存。下次分析使用 ${pendingSummary}。`
        : `连接成功 · ${getSelectedAgentName(nextHealth)}` });
    } catch (err) {
      if (!mountedRef.current) return;
      if (phase === "connect" || phase === "verify" || (err instanceof BridgeHttpError && [401, 403].includes(err.status))) {
        setConnectionFailed(true);
      }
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
      if (mountedRef.current) {
        setTesting(false);
        setReviewing(false);
      }
    }
  };

  const connectionSection = (
    <details className="settings-disclosure" open={connectionOpen} onToggle={event => setConnectionOpen(event.currentTarget.open)}>
      <summary><IconGear />Bridge 连接<span className="disclosure-meta">{statusMsg?.field ? "待修正" : connectionFailed ? "连接失败" : paired && liveHealth ? "已连接" : "待验证"}</span><IconChevronRight /></summary>
      <div className="settings-form">
        <div className="field">
          <label htmlFor="bridge-url">Bridge 地址</label>
          <input
            id="bridge-url" ref={urlRef}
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
            id="bridge-token" ref={tokenRef}
            aria-invalid={statusMsg?.field === "token" || undefined}
            aria-describedby={statusMsg?.field === "token" ? "bridge-token-error" : "bridge-token-hint"}
            readOnly={testing}
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="粘贴本机配对 Token"
          />
          {statusMsg?.field === "token" ? (
            <span id="bridge-token-error" className="field-hint" role="alert" style={{ color: "var(--danger-fg)" }}>
              {statusMsg.text}
            </span>
          ) : (
            <span id="bridge-token-hint" className="field-hint">自动配对不可用时，可从 ~/.issue-advisor/token 复制。</span>
          )}
        </div>
      </div>
    </details>
  );

  return (
    <div className="settings-page">
      <main className="main-scroll settings-scroll">
        <header className="settings-heading">
          <h1>分析设置</h1>
          <button className="btn settings-back" type="button" disabled={testing} onClick={onBack}>
            <IconArrowLeft /> 返回分析
          </button>
        </header>
        <form id="advisor-settings" className="settings-stack"
          onChange={event => {
            if (event.target instanceof HTMLElement && event.target.matches('select, input[type="radio"]')) {
              lastEditedControl.current = event.target;
            }
            setStatusMsg(null);
            setReviewing(false);
          }}
          onSubmit={event => { event.preventDefault(); void handleTestAndSave(); }}
        >
          {!liveHealth && connectionSection}
          {liveHealth && paired && (
            <section className="agent-panel">
              <fieldset className="agent-picker" disabled={testing}>
                <legend>默认分析 Agent</legend>
                {availableAgents.length > 0 ? (
                  <div className="agent-grid">
                    {availableAgents.map(agent => (
                      <label className="agent-tile" key={agent.id}>
                        <input type="radio" name="analysis-agent" value={agent.id}
                          checked={effectiveAgentId === agent.id}
                          onChange={() => selectAgent(agent.id)}
                        />
                        <span className="agent-name">{displayName(agent.label)}</span>
                        <span className="agent-transport">{agent.transport === "cli" ? "CLI 直连" : "ACP 协议"}
                          {agent.id === currentAgent?.id && <span className="agent-active"> · 当前默认</span>}
                        </span>
                      </label>
                    ))}
                  </div>
                ) : (
                  <div className="agent-empty">
                    <p>本机尚未检测到可用 Agent。</p>
                    <button type="button" className="btn" onClick={() => {
                      if (!downloadsRef.current) return;
                      downloadsRef.current.open = true;
                      downloadsRef.current.querySelector("summary")?.focus();
                    }}>查看安装选项</button>
                  </div>
                )}
              </fieldset>
              {availableAgents.length > 0 && !activeAgent?.available && (
                <p className="settings-error">当前默认 Agent 不可用，请选择已安装的工具。</p>
              )}
              {activeAgent?.available && (
                <p className="agent-note"><IconShieldCheck />{activeAgent.readOnlyNote}</p>
              )}
              {activeAgent?.available && (
                <div className="acp-options-box">
                  <div className="section-header" style={{ marginBottom: 4 }}>
                    <span className="section-title">
                      {directCli ? "CLI 模型" : "模型与运行参数"}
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
                  {cliModels && (
                    <div className="field">
                      <label htmlFor="cli-model">分析模型</label>
                      <select id="cli-model" value={cliModel} disabled={testing}
                        aria-invalid={invalidModel || undefined}
                        aria-describedby={invalidModel || !cliModels.length ? "cli-model-hint" : undefined}
                        onChange={event => {
                          const value = event.currentTarget.value;
                          setDraftSessionOptions(previous => {
                            const next = { ...previous };
                            if (value) next.model = value;
                            else delete next.model;
                            return next;
                          });
                        }}>
                        <option value="">CLI 默认</option>
                        {savedOptions.model && !cliModels.includes(savedOptions.model) && (
                          <option value={savedOptions.model} disabled={!isCliModelId(savedOptions.model)}>
                            {savedOptions.model}（已保存）
                          </option>
                        )}
                        {unlistedDraft && <option value={cliModel} disabled>{cliModel}（已移出列表）</option>}
                        {cliModels.map(id => <option key={id} value={id}>{id}</option>)}
                      </select>
                      {invalidModel ? (
                        <span id="cli-model-hint" className="settings-error">请重新选择模型，或选择「CLI 默认」。</span>
                      ) : !cliModels.length && (
                        <span id="cli-model-hint" className="field-hint">当前 CLI 未提供模型列表。</span>
                      )}
                    </div>
                  )}
                  {unsupportedSavedModel && (
                    <div className="field">
                      <span className="field-hint">{cliModel
                        ? `当前 CLI 不支持指定模型，已保存的模型为 ${savedOptions.model}。`
                        : "下次分析将使用 CLI 默认模型。"}</span>
                      {cliModel && <div><button type="button" className="btn btn-xs" disabled={testing}
                        onClick={() => { setDraftSessionOptions({}); setReviewing(false); setStatusMsg(null); }}>
                        恢复 CLI 默认
                      </button></div>}
                    </div>
                  )}
                  {probeData && !unsupportedSavedModel && cliModels === undefined && probeData.options.length === 0 && (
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


            </section>
          )}
          <details className="settings-disclosure" ref={downloadsRef}>
            <summary><IconExternalLink />安装更多 Agent<span className="disclosure-meta">ACP / CLI</span><IconChevronRight /></summary>
            <div className="settings-form">
              <span className="field-hint">打开官方安装页，按本机系统安装 CLI 或适配器。</span>
              {agentDownloads.map(({ id, label, url }) => {
                const agent = paired && liveHealth?.agents.find(item => (item.presetId ?? item.id) === id);
                return (
                  <div className="download-row" key={id}>
                    <a href={url} target="_blank" rel="noopener noreferrer">
                      {label} <IconExternalLink size={11} />
                    </a>
                    <span className={agent && agent.available ? "install-state installed" : "install-state"}>{agent ? (agent.available ? "已安装" : "未检测到") : "待检测"}</span>
                  </div>
                );
              })}
              {paired && liveHealth && (
                <div className="settings-action-group">
                  <button type="button" className="btn btn-xs" disabled={checking !== null || testing}
                    onClick={() => void refreshHealth("install")}>
                    <IconSync size={11} /> {checking === "install" ? "正在检测…" : "安装后重新检测"}
                  </button>
                  <div role="status" className="field-hint">{installFeedback}</div>
                </div>
              )}
            </div>
          </details>

          {liveHealth && connectionSection}
          {liveHealth && (
            <details className="settings-disclosure">
              <summary><IconRepo />本地仓库与 GitHub CLI<IconChevronRight /></summary>
              <div className="settings-form">
                <div className="field-hint">
                  为防止浏览器侧修改本机命令与路径，请在本地编辑配置文件：
                </div>
                <div className="code-box">{liveHealth.configPath}</div>
                {liveHealth.logPath && (
                  <div className="field">
                    <span className="field-label">日志文件</span>
                    <div className="code-box">{liveHealth.logPath}</div>
                  </div>
                )}
                <div className="settings-action-group">
                  <button type="button" className="btn btn-xs" disabled={!paired || checking !== null || testing}
                    onClick={() => void refreshHealth("config")}>
                    <IconSync size={11} /> {checking === "config" ? "正在检测…" : "重新检测配置"}
                  </button>
                  <div role="status" className="field-hint">{configFeedback}</div>
                </div>

                <div className="field">
                  <span className="field-label">GitHub CLI (gh) 状态</span>
                  <span className="field-hint">
                    {liveHealth.ghAvailable
                      ? "已登录（优先使用 gh 拉取完整 Issue 正文、评论及私有仓库）"
                      : "未检测到登录状态（将回退 GitHub REST API / 页面 DOM 提取）"}
                  </span>
                </div>

                <div className="field">
                  <span className="field-label">扫描根目录 (scanRoots)</span>
                  {liveHealth.scanRoots.length === 0 ? (
                    <span className="field-hint">
                      未配置扫描目录（默认会自动探测 ~/dev、~/repos、~/workspace、~/Projects 等常见目录，也可手动在 config.json 中添加，支持 ~ 路径）
                    </span>
                  ) : (
                    <div className="code-box">{liveHealth.scanRoots.join("\n")}</div>
                  )}
                </div>

                <div className="field">
                  <span className="field-label">手动仓库映射 (repoOverrides)</span>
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
        </form>
      </main>
      {(!upToDate || statusMsg) && <footer className="settings-footer">
        {statusMsg && !statusMsg.field && (
          <div className={statusMsg.kind === "ok" ? "save-feedback success" : "save-feedback settings-error"}
            role={statusMsg.kind === "ok" ? "status" : "alert"}>{statusMsg.text}</div>
        )}
        {reviewing && agentChanged && (
          <section ref={reviewRef} tabIndex={-1} className="settings-review" aria-label="待确认的设置" aria-live="polite">
            <strong>确认下次分析使用的配置</strong>
            <div>默认 Agent：{effectiveAgentId !== liveHealth?.selectedAgentId && (
              <>{liveHealth?.agents.find(agent => agent.id === liveHealth.selectedAgentId)?.label ?? liveHealth?.selectedAgentId} → </>
            )}{activeAgent?.label}</div>
            {(cliModels || unsupportedSavedModel) && <div>分析模型：{savedOptions.model !== draftSessionOptions.model &&
              <>{savedOptions.model || "CLI 默认"} → </>}{cliModel || "CLI 默认"}</div>}
            {probeData?.options.map(option => {
              const value = draftSessionOptions[option.id] ?? option.currentValue;
              const previous = savedOptions[option.id] ?? option.currentValue;
              const label = (id: string) => option.options.find(choice => choice.value === id)?.name ?? id;
              return <div key={option.id}>{option.name}：{previous !== value && <>{label(previous)} → </>}{label(value)}</div>;
            })}
          </section>
        )}
        {!upToDate && <div className="settings-footer-row">
          {!reviewing && (
            <div className="settings-current" role="status">
              <span>{agentChanged ? "待应用" : liveHealth ? "当前默认" : "连接状态"}</span>
              <strong>{agentChanged ? pendingSummary : currentAgent ? displayName(currentAgent.label) : liveHealth?.selectedAgentId || "等待连接 Bridge"}</strong>
            </div>
          )}
          <button className="btn btn-primary settings-submit" type="submit" form="advisor-settings"
            disabled={testing || checking !== null || cannotApply}>
            {reviewing ? <IconCheck /> : <IconChevronRight />}
            {testing ? "正在核对…" : reviewing ? "确认应用" : agentChanged ? "核对变更" : "测试并保存"}
          </button>
          {reviewing && <button type="button" className="btn" disabled={testing} onClick={event => {
            setReviewing(false);
            const fallback = event.currentTarget.closest(".settings-page")?.querySelector<HTMLInputElement>('input[name="analysis-agent"]:checked');
            (lastEditedControl.current?.isConnected ? lastEditedControl.current : fallback)?.focus();
          }}>继续编辑</button>}
        </div>}
      </footer>}
    </div>
  );
};
