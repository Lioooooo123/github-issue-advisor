import { getConfigPath, getTokenPath } from "./config.js";
import { startBridgeServer } from "./server.js";

async function main() {
  const handle = await startBridgeServer();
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
