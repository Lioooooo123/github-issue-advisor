import React, { useCallback, useEffect, useRef, useState } from "react";
import type { AgentProbeResponse, BridgeHealth } from "@issue-advisor/shared";
import {
  BridgeHttpError,
  fetchBridgeHealth,
  probeAgentOptions,
  updateSelectedAgent,
} from "../../utils/bridge-api.js";
import type { ExtensionSettings } from "../../utils/storage.js";
import { IconArrowLeft, IconCheck, IconShieldCheck, IconSync } from "./icons.js";

interface SettingsViewProps {
  settings: ExtensionSettings;
  health: BridgeHealth | null;
  onBack: () => void;
  onSaved: (nextSettings: ExtensionSettings, nextHealth: BridgeHealth | null) => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  health,
  onBack,
  onSaved,
}) => {
  const [bridgeUrl, setBridgeUrl] = useState(settings.bridgeUrl);
  const [token, setToken] = useState(settings.token);
  const [selectedAgentId, setSelectedAgentId] = useState(health?.selectedAgentId ?? "");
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
      savedOverrides: Record<string, string>,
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
        setDraftSessionOptions(savedOverrides);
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

  useEffect(() => {
    ++probeSequence.current;
    setProbeData(null);
    setProbeError(null);
    setProbing(false);
    if (!paired || !liveHealth || !effectiveAgentId) return;
    const agent = liveHealth.agents.find((a) => a.id === effectiveAgentId);
    if (!agent?.available) {
      setProbeData(null);
      setProbeError(null);
      return;
    }
    const saved = liveHealth.agentSessionOptions?.[effectiveAgentId] ?? {};
    setDraftSessionOptions(saved);
    void loadAgentOptions(
      settings.bridgeUrl,
      settings.token,
      effectiveAgentId,
      saved,
      false,
    );
    return () => { ++probeSequence.current; };
  }, [paired, settings.bridgeUrl, settings.token, effectiveAgentId, liveHealth, loadAgentOptions]);

  const handleTestAndSave = async () => {
    setTesting(true);
    setStatusMsg(null);
    const cleanedUrl = (bridgeUrl.trim() || "http://127.0.0.1:4319").replace(/\/+$/, "");
    const cleanedToken = token.trim();

    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(cleanedUrl)) {
      setTesting(false);
      setStatusMsg({
        kind: "err",
        field: "url",
        text: "Bridge 地址必须为 http://127.0.0.1:<端口>（不支持 localhost 或其他主机）",
      });
      return;
    }

    if (!cleanedToken) {
      setTesting(false);
      setStatusMsg({ kind: "err", field: "token", text: "请输入配对 Token 后再测试连接。" });
      return;
    }

    try {
      const nextHealth = await fetchBridgeHealth(cleanedUrl, cleanedToken);
      let finalAgentId = selectedAgentId || nextHealth.selectedAgentId;
      const cleanSessionOpts: Record<string, string> = {};
      if (probeData && probeData.agentId === finalAgentId) {
        for (const [k, v] of Object.entries(draftSessionOptions)) {
          if (k.toLowerCase() !== "mode" && v.trim()) {
            cleanSessionOpts[k] = v.trim();
          }
        }
      }

      const shouldUpdateConfig =
        finalAgentId !== nextHealth.selectedAgentId ||
        (probeData && probeData.agentId === finalAgentId);

      if (shouldUpdateConfig && finalAgentId) {
        await updateSelectedAgent(
          cleanedUrl,
          cleanedToken,
          finalAgentId,
          probeData && probeData.agentId === finalAgentId ? cleanSessionOpts : undefined,
        );
        nextHealth.selectedAgentId = finalAgentId;
        if (probeData && probeData.agentId === finalAgentId) {
          nextHealth.agentSessionOptions = {
            ...(nextHealth.agentSessionOptions ?? {}),
            [finalAgentId]: cleanSessionOpts,
          };
        }
      } else {
        finalAgentId = nextHealth.selectedAgentId;
        setSelectedAgentId(finalAgentId);
      }

      setLiveHealth(nextHealth);
      const nextSettings: ExtensionSettings = {
        ...settings,
        bridgeUrl: cleanedUrl,
        token: cleanedToken,
      };
      onSaved(nextSettings, nextHealth);
      const optSummary = Object.entries(cleanSessionOpts)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      setStatusMsg({
        kind: "ok",
        text: `连接成功（Bridge v${nextHealth.version} · Agent: ${finalAgentId}${optSummary ? ` · ${optSummary}` : ""}）`,
      });
    } catch (err) {
      if (err instanceof BridgeHttpError && err.status === 401) {
        setStatusMsg({ kind: "err", field: "token", text: "Token 验证失败。请从 ~/.issue-advisor/token 重新复制后再试。" });
      } else if (err instanceof BridgeHttpError && err.status === 403) {
        setStatusMsg({ kind: "err", text: "请求被 Bridge 安全校验拒绝（检查 Host/扩展 ID）" });
      } else {
        setStatusMsg({
          kind: "err",
          text: `无法连接到 ${cleanedUrl}，请确认本地 Bridge 已启动。`,
        });
      }
    } finally {
      setTesting(false);
    }
  };

  const activeAgent = liveHealth?.agents.find((a) => a.id === effectiveAgentId);

  return (
    <div className="main-scroll">
      <div className="section-header">
        <button className="btn btn-xs" type="button" onClick={onBack}>
          <IconArrowLeft size={12} /> 返回分析
        </button>
        <span className="section-title">Bridge 与 ACP 设置</span>
      </div>

      <form className="card settings-form"
        onChange={() => setStatusMsg(null)}
        onSubmit={(event) => {
          event.preventDefault();
          if (!testing) void handleTestAndSave();
        }}
      >
        <div className="field">
          <label htmlFor="bridge-url">1. Bridge 地址</label>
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
          <label htmlFor="bridge-token">2. 配对 Token</label>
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

        <div className="field">
          <label htmlFor="agent-select">3. ACP Agent 预设</label>
          <select
            id="agent-select"
            value={effectiveAgentId}
            onChange={(e) => {
              const nextId = e.target.value;
              setSelectedAgentId(nextId);
              setProbeData(null);
            }}
            disabled={!liveHealth}
          >
            {!liveHealth ? (
              <option value="">请先测试连接获取本机 Agent 列表</option>
            ) : (
              liveHealth.agents.map((a) => (
                <option key={a.id} value={a.id} disabled={!a.available}>
                  {a.label}{" "}
                  {a.available ? (a.readOnlyVerified ? "· 只读已验证" : "· 未验证") : "· 未安装"}
                </option>
              ))
            )}
          </select>
          {activeAgent && (
            <span className="field-hint" style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <IconShieldCheck size={12} />
              {activeAgent.readOnlyNote}
            </span>
          )}
        </div>

        {paired && liveHealth && activeAgent?.available && (
          <div className="acp-options-box">
            <div className="section-header" style={{ marginBottom: 4 }}>
              <span className="section-title">
                4. ACP 运行参数（模型 / 速度 / 思考深度）
              </span>
              <button
                type="button"
                className="btn btn-xs"
                disabled={probing}
                onClick={() =>
                  void loadAgentOptions(
                    settings.bridgeUrl,
                    settings.token,
                    effectiveAgentId,
                    draftSessionOptions,
                    true,
                  )
                }
              >
                <IconSync size={11} /> {probing ? "探测中..." : "刷新参数"}
              </button>
            </div>

            {probing && !probeData && (
              <span className="field-hint">正在向 {activeAgent.label} 探测可用模型与性能选项...</span>
            )}

            {probeError && (
              <span className="field-hint" style={{ color: "var(--danger-fg)" }}>
                探测参数失败：{probeError}
              </span>
            )}

            {probeData && probeData.options.length === 0 && (
              <span className="field-hint">该 Agent 未暴露可调整的会话参数，将使用默认配置。</span>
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
                        value={currentSelected}
                        onChange={(e) =>
                          setDraftSessionOptions((prev) => ({
                            ...prev,
                            [opt.id]: e.target.value,
                          }))
                        }
                      >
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

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            className="btn btn-primary"
            type="submit"
            disabled={testing}
          >
            <IconSync size={12} /> {testing ? "测试中..." : "测试并保存"}
          </button>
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
        <div className="card settings-form">
          <div className="section-title">本地仓库索引配置（只读展示）</div>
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
      )}
    </div>
  );
};
