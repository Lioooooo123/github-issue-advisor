import { describe, expect, it } from "vitest";
import { TRIGGER_BUTTON_ID, createButtonSynchronizer } from "../content-button.js";

describe("createButtonSynchronizer (M8)", () => {
  it("never inserts duplicate buttons when syncButton is called concurrently", async () => {
    document.body.innerHTML = `
      <div data-testid="issue-header">
        <div class="Actions-module"></div>
      </div>
    `;

    let resolveFirst!: (n: number) => void;
    let resolveSecond!: (n: number) => void;
    let calls = 0;

    const syncer = createButtonSynchronizer({
      doc: document,
      getHref: () => "https://github.com/acme/web-app/issues/12",
      getCachedVersionCount: () => {
        calls++;
        if (calls === 1) {
          return new Promise<number>((r) => {
            resolveFirst = r;
          });
        }
        return new Promise<number>((r) => {
          resolveSecond = r;
        });
      },
      onTriggerClick: () => {},
    });

    const p1 = syncer.syncButton(true);
    const p2 = syncer.syncButton(true);

    // Resolve out-of-order: second finishes first, then stale first finishes
    resolveSecond(2);
    await p2;
    resolveFirst(0);
    await p1;

    const buttons = document.querySelectorAll(`#${TRIGGER_BUTTON_ID}`);
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.textContent).toContain("v2");
  });
});

it("promotes a floating trigger when the issue header arrives", async () => {
  document.body.replaceChildren();
  const syncer = createButtonSynchronizer({
    doc: document, getHref: () => "https://github.com/a/b/issues/1",
    getCachedVersionCount: async () => 3, onTriggerClick() {},
  });
  await syncer.syncButton();
  const button = document.getElementById(TRIGGER_BUTTON_ID)!;
  expect(button.dataset.floating).toBe("true");
  const header = document.createElement("div");
  header.dataset.component = "PH_Actions";
  document.body.append(header);
  await syncer.syncButton();
  expect(header.firstElementChild).toBe(button);
  expect(button.dataset.floating).toBe("false");
  expect(button.style.position).not.toBe("fixed");
  expect(button.textContent).toContain("v3");
});
