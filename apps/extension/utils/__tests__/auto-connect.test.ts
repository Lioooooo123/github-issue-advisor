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

it("checks native discovery when an obsolete saved port responds with 404", async () => {
  const native = vi.fn(async () => ({ port: 4321, token: "z".repeat(64) }));
  vi.stubGlobal("chrome", { runtime: { sendNativeMessage: native },
    storage: { local: { get: async () => ({}), set: vi.fn() } } });
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({}, {status: 404}))
    .mockResolvedValueOnce(Response.json(health)));
  expect((await connectBridge({ ...settings, token: "old" })).state).toBe("connected");
  expect(native).toHaveBeenCalledTimes(1);
});

it("preserves pairing on slow health checks", async () => {
  vi.stubGlobal("chrome", { runtime: {} });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValueOnce(Response.json({ ok: true })));
  expect((await connectBridge({ ...settings, token: "saved" })).state).toBe("health_error");
});
