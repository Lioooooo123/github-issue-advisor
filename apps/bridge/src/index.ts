import { randomBytes } from "node:crypto";
import { registerNativePairing } from "./native-pairing.js";
import { getAdvisorHomeDir, getConfigPath, getTokenPath } from "./config.js";
import { startBridgeServer } from "./server.js";

async function main() {
  const nativeToken = randomBytes(32).toString("hex");
  const handle = await startBridgeServer({ nativeToken });
  const stopPairing = await registerNativePairing(getAdvisorHomeDir(), handle.port, nativeToken).catch((err) => {
    console.warn("Automatic pairing unavailable; manual pairing is available in settings.", err.message);
  });
  console.log("");
  console.log("=======================================================");
  console.log("  GitHub Issue Advisor — Local ACP Bridge");
  console.log("=======================================================");
  console.log(`  URL:     http://127.0.0.1:${handle.port}`);
  console.log(`  Agent:   ${handle.config.selectedAgentId}`);
  console.log(`  Config:  ${getConfigPath()}`);
  console.log(`  Token:   stored in ${getTokenPath()} (chmod 600)`);
  console.log(`           run: cat ${getTokenPath()}`);
  console.log("=======================================================");
  console.log("");

  const shutdown = async () => {
    console.log("\nShutting down ACP Bridge...");
    await stopPairing?.();
    await handle.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Failed to start ACP Bridge:", err);
  process.exit(1);
});
