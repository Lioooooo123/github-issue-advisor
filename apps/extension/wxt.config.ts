import { defineConfig } from "wxt";
import { EXTENSION_MANIFEST_KEY } from "@issue-advisor/shared";

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  manifest: {
    name: "GitHub Issue Advisor",
    description:
      "Read-only code-aware GitHub Issue triage and iterative follow-up powered by your local ACP agent or CLI.",
    version: "0.1.0",
    key: EXTENSION_MANIFEST_KEY,
    permissions: ["sidePanel", "scripting", "storage", "nativeMessaging"],
    host_permissions: ["https://github.com/*", "http://127.0.0.1/*"],
    action: {
      default_title: "GitHub Issue Advisor",
    },
    side_panel: {
      default_path: "sidepanel.html",
    },
  },
});
