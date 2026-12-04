import { afterEach, expect, it, vi } from "vitest";
import { connectBridge } from "../auto-connect.js";
const settings = { bridgeUrl: "http://127.0.0.1:4319", token: "", preferredLocalPaths: {} };
const health = { selectedAgentId: "opencode" };
afterEach(() => vi.unstubAllGlobals());

it("discovers the running port and saves the token only after authenticated health succeeds", async () => {
  const token = "a".repeat(64);
  const set = vi.fn();
  vi.stubGlobal("chrome", { runtime: { sendNativeMessage: async () => ({ port: 4320, token }) },
    storage: { local: { get: async () => ({}), set } } });
  const fetch = vi.fn(async () => Response.json(health));
  vi.stubGlobal("fetch", fetch);
  const result = await connectBridge(settings);
  expect(result.health).toEqual(health);
  expect(result.settings.token).toBe(token);
  expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:4320/api/health", expect.objectContaining({
    headers: { Authorization: "Bearer " + token },
  }));
  expect(set).toHaveBeenCalledTimes(1);
});

it("leaves manual pairing available if native messaging is unavailable", async () => {
  vi.stubGlobal("chrome", { runtime: {} });
  vi.stubGlobal("fetch", async () => Response.json({ ok: true }));
  expect(await connectBridge(settings)).toMatchObject({ state: "unpaired", settings });
});
