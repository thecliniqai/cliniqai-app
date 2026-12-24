import type { Page } from "@playwright/test";

const CONSULT_WORKSPACE = "[data-consult-workspace]";

/**
 * Waits until React has hydrated the element matched by `selector` (it carries a `__reactProps$` key once its handlers are attached). A click or a key press
 * before that point is silently lost; WebKit (iphone-15) hydrates later than Chromium, which is how this was found (09B-02b).
 *
 * For the consult workspace (the default) it also waits for the keyboard shortcuts' ready marker: their `keydown` listener is attached in a passive effect,
 * which can run after the props are set, so an Alt+digit pressed right after hydration was lost (the flaky Alt+1 to Alt+5 test on a phone).
 */
export async function awaitHydrated(page: Page, selector = CONSULT_WORKSPACE): Promise<void> {
  await page.waitForFunction(
    ({ sel, shortcuts }) => {
      const el = document.querySelector(sel);
      if (el === null || !Object.keys(el).some((k) => k.startsWith("__reactProps$"))) return false;
      return !shortcuts || document.documentElement.dataset.consultShortcuts === "ready";
    },
    { sel: selector, shortcuts: selector === CONSULT_WORKSPACE },
    { timeout: 15_000 },
  );
}

/**
 * Waits for the front desk's single-key shortcuts (W, B, N, ?) to listen: `FrontDeskSheets` attaches its `keydown` listener in a passive effect and then
 * marks the root `data-front-desk-keys="ready"`. A key pressed before that is lost (CI run 51532520930: B pressed 10 ms after the Schedule hydrated).
 */
export async function frontDeskKeysReady(page: Page): Promise<void> {
  await page.waitForFunction(() => document.documentElement.dataset.frontDeskKeys === "ready", undefined, { timeout: 15_000 });
}
