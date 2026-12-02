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
