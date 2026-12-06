import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { registerNativePairing, resolveBuiltBridgeEntry } from "./native-pairing.js";
import { getAdvisorHomeDir, getConfigPath, getLogPath, getTokenPath } from "./config.js";
import { BridgeLogger } from "./logger.js";
import { startBridgeServer } from "./server.js";

async function main() {
  const nativeToken = randomBytes(32).toString("hex");
  const logger = new BridgeLogger();
  const idleExitMs = Number(process.env.ISSUE_ADVISOR_IDLE_EXIT_MS);
  let shuttingDown = false;
  const handle = await startBridgeServer({
    nativeToken, logger,
    idleExitMs: Number.isSafeInteger(idleExitMs) && idleExitMs > 0 ? idleExitMs : undefined,
    onIdle: () => void shutdown("idle"),
  });
  logger.log("bridge.start", { meta: { port: handle.port } });
  const entry = resolveBuiltBridgeEntry();
  const pairing = registerNativePairing(getAdvisorHomeDir(), handle.port, nativeToken, undefined, {
    autoStartEntry: existsSync(entry) ? entry : undefined,
  }).catch((err) => {
    console.warn("Automatic pairing unavailable; manual pairing is available in settings.", err.message);
  });
  await pairing;
  console.log("");
  console.log("=======================================================");
  console.log("  GitHub Issue Advisor — Local Bridge");
  console.log("=======================================================");
  console.log(`  URL:     http://127.0.0.1:${handle.port}`);
  console.log(`  Agent:   ${handle.config.selectedAgentId}`);
  console.log(`  Config:  ${getConfigPath()}`);
  console.log(`  Logs:    ${getLogPath()}`);
  console.log(`  Token:   stored in ${getTokenPath()} (chmod 600)`);
  console.log(`           run: cat ${getTokenPath()}`);
  console.log("=======================================================");
  console.log("");

  async function shutdown(signal: NodeJS.Signals | "idle") {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log("bridge.shutdown", { meta: { signal } });
    setTimeout(() => process.exit(1), 3000).unref();
    console.log("\nShutting down Bridge...");
    const stopPairing = await pairing;
    await stopPairing?.();
    await handle.close();
    process.exit(0);
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("Failed to start Bridge:", err);
  process.exit(1);
});
