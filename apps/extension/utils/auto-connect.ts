import { NATIVE_PAIRING_HOST, type BridgeHealth } from "@issue-advisor/shared";
import { BridgeHttpError, fetchBridgeHealth, pingBridge } from "./bridge-api.js";
import { saveSettings, type ExtensionSettings } from "./storage.js";

interface Connection {
  settings: ExtensionSettings;
  state: "connected" | "unreachable" | "unpaired" | "health_error";
  health: BridgeHealth | null;
}

export async function connectBridge(settings: ExtensionSettings): Promise<Connection> {
  let needsPairing = !settings.token;
  if (settings.token) {
    try {
      const health = await fetchBridgeHealth(settings.bridgeUrl, settings.token);
      return { settings, health, state: "connected" };
    } catch (error) {
      needsPairing = error instanceof BridgeHttpError && error.status === 401;
    }
  }

  try {
    const pair = await chrome.runtime.sendNativeMessage(NATIVE_PAIRING_HOST, { type: "pair" });
    if (pair && Number.isInteger(pair.port) && pair.port > 0 && pair.port <= 65535 &&
        typeof pair.token === "string" && pair.token.length >= 32) {
      const bridgeUrl = `http://127.0.0.1:${pair.port}`;
      needsPairing = false;
      const health = await fetchBridgeHealth(bridgeUrl, pair.token);
      const saved = await saveSettings({ bridgeUrl, token: pair.token });
      return { settings: saved, health, state: "connected" };
    }
  } catch {
    // Older installations and unsupported browsers can still pair in Settings.
  }
  const alive = await pingBridge(settings.bridgeUrl);
  const state = !alive ? "unreachable" : needsPairing ? "unpaired" : "health_error";
  return { settings, health: null, state };
}
