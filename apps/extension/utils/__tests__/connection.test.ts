import { afterEach, expect, it, vi } from "vitest";
import { probeAgentOptions } from "../bridge-api.js";
import { extractIssueFromTabDom } from "../dom-extractor.js";

afterEach(() => vi.unstubAllGlobals());

it("rejects non-loopback Bridge addresses before fetching", async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  await expect(probeAgentOptions("https://example.org", "test", "agent")).rejects.toThrow();
  expect(fetchMock).not.toHaveBeenCalled();
});

it("discards fallback DOM data collected from another issue", async () => {
  vi.stubGlobal("chrome", { scripting: { executeScript: async () => [{ result: {
    pageUrl: "https://github.com/acme/app/issues/2", title: "Second", body: "",
    comments: [], labels: [], truncated: false,
  } }] } });
  expect(await extractIssueFromTabDom(1, "https://github.com/acme/app/issues/1")).toBeNull();
});
