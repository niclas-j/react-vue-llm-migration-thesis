import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { unsupportedFrameworkTestRunner } from "../portierung/port.js";
import { isE2ESpec, loadBundle, portTargets } from "./bundle.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const PLAYWRIGHT = `import { test, expect } from "@playwright/test";
test("startseite", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("h1")).toHaveText("Apple");
});
`;
const CYPRESS = `describe("navigation", () => {
  it("klappt auf", () => {
    cy.visit("http://127.0.0.1:8000");
    cy.contains("Running").should("be.visible");
  });
});
`;
const VITEST = `import { mount } from "@vue/test-utils";
import { expect, it } from "vitest";
import App from "../src/App.vue";
it("rendert", () => {
  expect(mount(App).text()).toContain("Apple");
});
`;

function writeBundle(tests: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-e2e-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "closure", "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "meta.json"),
    JSON.stringify({ sourceFramework: "vue", targetFramework: "react", stufe: "S4", aliases: [] }),
  );
  fs.writeFileSync(path.join(root, "entry.json"), JSON.stringify({ file: "src/main.ts" }));
  fs.writeFileSync(path.join(root, "closure", "src", "main.ts"), "export {};\n");
  for (const [rel, content] of Object.entries(tests)) {
    fs.mkdirSync(path.dirname(path.join(root, "tests", rel)), { recursive: true });
    fs.writeFileSync(path.join(root, "tests", rel), content);
  }
  return root;
}

describe("E2E-Specs vor dem LLM-Schritt (Protokoll 06, Punkt 6)", () => {
  it("schließt ein Playwright-only-Bündel mit „nur E2E-Specs“ aus", () => {
    const ctx = loadBundle(writeBundle({ "tests/app.spec.ts": PLAYWRIGHT }));
    expect(ctx.specBundle).toEqual([]);
    expect(ctx.helperBundle).toEqual([]);
    expect(ctx.e2eBundle.map((f) => f.rel)).toEqual(["tests/app.spec.ts"]);
    expect(ctx.srcNumTests).toBe(0);
    expect(portTargets(ctx)).toEqual([]);
    expect(unsupportedFrameworkTestRunner(ctx)).toBe("nur E2E-Specs (tests/app.spec.ts)");
  });

  it("schließt eine Cypress-.spec.js mit cy.visit( aus", () => {
    const ctx = loadBundle(writeBundle({ "cypress/e2e/specs/nav.spec.js": CYPRESS }));
    expect(ctx.specBundle).toEqual([]);
    expect(ctx.helperBundle).toEqual([]);
    expect(unsupportedFrameworkTestRunner(ctx)).toBe(
      "nur E2E-Specs (cypress/e2e/specs/nav.spec.js)",
    );
  });

  it("lässt einen Vitest-Komponententest unverändert", () => {
    const ctx = loadBundle(writeBundle({ "tests/App.spec.ts": VITEST }));
    expect(ctx.specBundle.map((f) => f.rel)).toEqual(["tests/App.spec.ts"]);
    expect(ctx.e2eBundle).toEqual([]);
    expect(ctx.srcNumTests).toBe(1);
    expect(unsupportedFrameworkTestRunner(ctx)).toBeNull();
  });

  it("hält im gemischten Bündel E2E-Specs aus Spec, Helfer, Prompt und Kennzahlen heraus", () => {
    const ctx = loadBundle(
      writeBundle({
        "tests/App.spec.ts": VITEST,
        "e2e/app.spec.ts": PLAYWRIGHT,
        "cypress/e2e/nav.cy.js": CYPRESS,
      }),
    );
    expect(ctx.specBundle.map((f) => f.rel)).toEqual(["tests/App.spec.ts"]);
    expect(ctx.helperBundle).toEqual([]);
    expect(ctx.e2eBundle.map((f) => f.rel).sort()).toEqual([
      "cypress/e2e/nav.cy.js",
      "e2e/app.spec.ts",
    ]);
    expect(portTargets(ctx).map((p) => p.rel)).toEqual(["tests/App.spec.ts"]);
    expect(ctx.sourceTestCode).not.toContain("page.goto");
    expect(ctx.sourceTestCode).not.toContain("cy.visit");
    expect(ctx.srcNumTests).toBe(1);
    expect(unsupportedFrameworkTestRunner(ctx)).toBeNull();
  });

  it("erkennt E2E am Laufzeitsignal, nicht am Namen", () => {
    expect(isE2ESpec("src/a.spec.ts", PLAYWRIGHT)).toBe(true);
    expect(isE2ESpec("src/a.spec.ts", "await page.goto('/');")).toBe(true);
    expect(isE2ESpec("src/a.spec.ts", "import { mount } from 'cypress/vue';")).toBe(false);
    expect(isE2ESpec("src/a.cy.ts", "")).toBe(true);
    expect(isE2ESpec("src/a.spec.ts", VITEST)).toBe(false);
  });
});
