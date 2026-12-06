import { access } from "node:fs/promises";
import { getAdvisorHomeDir, getConfigPath, getLogPath, loadOrCreateConfig, loadOrCreateToken } from "./config.js";
import { installNativePairingHost, resolveBuiltBridgeEntry } from "./native-pairing.js";

async function setup() {
  const bridgeEntry = resolveBuiltBridgeEntry();
  await access(bridgeEntry);
  const config = await loadOrCreateConfig();
  await loadOrCreateToken();
  const { manifestPaths } = await installNativePairingHost({
    home: getAdvisorHomeDir(), port: config.port, autoStartEntry: bridgeEntry, pathEnv: process.env.PATH,
  });
  if (!manifestPaths.length) throw new Error("自动注册支持 macOS 和 Linux。此平台请运行 pnpm dev:bridge 并手动配对。");
  console.log("Chrome / Chromium 已注册原生通信宿主，将在扩展连接时自动启动 Bridge。");
  console.log("日常使用无需运行 pnpm dev:bridge。");
  for (const file of manifestPaths) console.log("浏览器清单", file);
  console.log("Bridge 入口", bridgeEntry);
  console.log("配置文件", getConfigPath());
  console.log("运行日志", getLogPath());
}

setup().catch(error => {
  console.error("Bridge 注册失败", error.message);
  process.exitCode = 1;
});
