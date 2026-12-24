// The browser test every file shares: any script error on a page fails the test that saw it.
import { expect, test as base } from "@playwright/test";

export { expect };

export const test = base.extend<{ faults: void }>({
  faults: [
    async ({ page }, use) => {
      const faults: string[] = [];
      page.on("pageerror", (error) => faults.push(error.message));
      // The missing address is asked for on purpose, and the browser logs its 404.
      page.on("console", (m) => m.type() === "error" && !m.text().includes("404") && faults.push(m.text()));
      await use();
      expect(faults).toEqual([]);
    },
    { auto: true },
  ],
});
