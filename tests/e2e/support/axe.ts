/**
 * The axe builder every e2e scan uses: `analyze()` first waits until no finite animation or transition is running
 * (support/settle.ts), so a scan never reads a colour part-way through a fade.
 *
 * Why here and not in each spec (2026-12-25, run 51767416480): two scans without the wait, the invoice sheet's refund
 * form and the "Make owner" dialog, failed contrast mid-fade on a faster runner and passed on retry; 24 more files had
 * the same gap. ESLint refuses a direct `@axe-core/playwright` import under tests/e2e.
 */
import BaseAxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { settleAnimations } from "./settle";

export default class AxeBuilder extends BaseAxeBuilder {
  readonly #page: Page;

  constructor(params: { page: Page }) {
    super(params);
    this.#page = params.page;
  }

  override async analyze(): ReturnType<BaseAxeBuilder["analyze"]> {
    await settleAnimations(this.#page);
    return super.analyze();
  }
}
