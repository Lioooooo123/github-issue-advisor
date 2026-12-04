import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SettingsView } from "../../entrypoints/sidepanel/SettingsView.js";

it("keeps a rejected pairing draft editable and saves only after successful verification", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ code: "unauthorized" }, { status: 401 }))
    .mockResolvedValueOnce(Response.json({
      version: "1", selectedAgentId: "demo", agents: [], scanRoots: [], repoOverrides: {},
    }));
  vi.stubGlobal("fetch", fetchMock);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onSaved = vi.fn();
  try {
    await act(async () => root.render(<SettingsView
      settings={{ bridgeUrl: "http://127.0.0.1:4319", token: "draft", preferredLocalPaths: {} }}
      health={null} onBack={() => {}} onSaved={onSaved}
    />));
    const submit = host.querySelector<HTMLButtonElement>("button.btn-primary")!;
    await act(async () => submit.click());
    expect(onSaved).not.toHaveBeenCalled();
    const input = host.querySelector<HTMLInputElement>("#bridge-token")!;
    expect(input.value).toBe("draft");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    await act(async () => submit.click());
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(input.hasAttribute("aria-invalid")).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
