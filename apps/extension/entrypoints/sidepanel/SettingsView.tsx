import React, { useState } from "react";
import type { BridgeHealth } from "@issue-advisor/shared";
import {
  BridgeHttpError,
  fetchBridgeHealth,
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
  const [allowUnverified, setAllowUnverified] = useState(settings.allowUnverifiedReadOnly);
  const [testing, setTesting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [liveHealth, setLiveHealth] = useState<BridgeHealth | null>(health);

  const handleTestAndSave = async () => {
    setTesting(true);
    setStatusMsg(null);
    const cleanedUrl = (bridgeUrl.trim() || "http://127.0.0.1:4319").replace(/\/+$/, "");
    const cleanedToken = token.trim();

    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(cleanedUrl)) {
      setTesting(false);
      setStatusMsg({
        kind: "err",
        text: "Bridge 地址必须为 http://127.0.0.1:<端口>（不支持 localhost 或其他主机）",
      });
      return;
    }

    try {
      const nextHealth = await fetchBridgeHealth(cleanedUrl, cleanedToken);
      let finalAgentId = selectedAgentId || nextHealth.selectedAgentId;
      if (finalAgentId && finalAgentId !== nextHealth.selectedAgentId) {
        await updateSelectedAgent(cleanedUrl, cleanedToken, finalAgentId);
        nextHealth.selectedAgentId = finalAgentId;
      } else {
        finalAgentId = nextHealth.selectedAgentId;
        setSelectedAgentId(finalAgentId);
      }

      setLiveHealth(nextHealth);
      const nextSettings: ExtensionSettings = {
        ...settings,
        bridgeUrl: cleanedUrl,
        token: cleanedToken,
        allowUnverifiedReadOnly: allowUnverified,
      };
      onSaved(nextSettings, nextHealth);
      setStatusMsg({
        kind: "ok",
        text: `连接成功（Bridge v${nextHealth.version} · Agent: ${finalAgentId}）`,
      });
    } catch (err) {
      const nextSettings: ExtensionSettings = {
        ...settings,
        bridgeUrl: cleanedUrl,
        token: cleanedToken,
        allowUnverifiedReadOnly: allowUnverified,
      };
      onSaved(nextSettings, null);
      if (err instanceof BridgeHttpError && err.status === 401) {
        setStatusMsg({ kind: "err", text: "配对 Token 无效，请核对 ~/.issue-advisor/token" });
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

  const activeAgent = liveHealth?.agents.find(
    (a) => a.id === (selectedAgentId || liveHealth.selectedAgentId),
  );

  return (
    <div className="main-scroll">
      <div className="section-header">
        <button className="btn btn-xs" type="button" onClick={onBack}>
          <IconArrowLeft size={12} /> 返回分析
        </button>
        <span className="section-title">Bridge 与 ACP 设置</span>
      </div>

      <div className="card settings-form">
        <div className="field">
          <label htmlFor="bridge-url">1. Bridge 地址</label>
          <input
            id="bridge-url"
            type="text"
            value={bridgeUrl}
            onChange={(e) => setBridgeUrl(e.target.value)}
            placeholder="http://127.0.0.1:4319"
          />
          <span className="field-hint">仅允许连接本机 127.0.0.1</span>
        </div>

        <div className="field">
          <label htmlFor="bridge-token">2. 配对 Token</label>
          <input
            id="bridge-token"
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="粘贴终端打印或 ~/.issue-advisor/token 中的 Token"
          />
          <span className="field-hint">首次启动 Bridge 会在终端打印并保存到 ~/.issue-advisor/token</span>
        </div>

        <div className="field">
          <label htmlFor="agent-select">3. ACP Agent 预设</label>
          <select
            id="agent-select"
            value={selectedAgentId || liveHealth?.selectedAgentId || ""}
            onChange={(e) => setSelectedAgentId(e.target.value)}
            disabled={!liveHealth}
          >
            {!liveHealth ? (
              <option value="">请先测试连接获取本机 Agent 列表</option>
            ) : (
              liveHealth.agents.map((a) => (
                <option key={a.id} value={a.id} disabled={!a.available}>
                  {a.label} {a.available ? (a.readOnlyVerified ? "· 只读已验证" : "· 未验证") : "· 未安装"}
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

        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
          <input
            type="checkbox"
            checked={allowUnverified}
            onChange={(e) => setAllowUnverified(e.target.checked)}
          />
          允许在无法核对只读模式的 Agent 上继续运行（仍受快照隔离与事后验污保护）
        </label>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            className="btn btn-primary"
            type="button"
            disabled={testing}
            onClick={() => void handleTestAndSave()}
          >
            <IconSync size={12} /> {testing ? "测试中..." : "保存并测试连接"}
          </button>
        </div>

        {statusMsg && (
          <div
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
      </div>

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
