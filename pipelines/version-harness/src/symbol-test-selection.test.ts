import assert from "node:assert/strict";
import { test } from "vitest";
import { isExecutableScopedTest } from "./symbol-test-selection.js";

test("akzeptiert ausführbare Unit- und Component-Testdateien", () => {
  assert.equal(isExecutableScopedTest("src/App.test.ts", "test('app', () => {})"), true);
  assert.equal(
    isExecutableScopedTest("shell/components/__tests__/Carousel.ts", "test('carousel', () => {})"),
    true,
  );
});

test("verwirft Cypress-Specs, Page Objects, Blueprints und Supportdateien", () => {
  assert.equal(
    isExecutableScopedTest("cypress/e2e/tests/pages/home.spec.ts", "cy.visit('/')"),
    false,
  );
  assert.equal(
    isExecutableScopedTest("cypress/e2e/po/pages/home.po.ts", "export class HomePage {}"),
    false,
  );
  assert.equal(
    isExecutableScopedTest("cypress/e2e/blueprints/users-get.ts", "cy.intercept('/users')"),
    false,
  );
  assert.equal(
    isExecutableScopedTest("cypress/support/commands.ts", "Cypress.Commands.add('login', fn)"),
    false,
  );
});

test("verwirft Playwright-Orakel im scoped Unit-Runner", () => {
  assert.equal(
    isExecutableScopedTest(
      "tests/login.spec.ts",
      "import { test } from '@playwright/test'; test('login', async () => {})",
    ),
    false,
  );
});
