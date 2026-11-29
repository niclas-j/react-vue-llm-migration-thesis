import * as path from "node:path";

const UNIT_TEST_FILE = /\.(?:test|spec)\.[mc]?[jt]sx?$/i;
const DIRECT_TEST_DIRECTORY = /(?:^|\/)__tests__\/[^/]+\.[mc]?[jt]sx?$/i;
const E2E_DIRECTORY = /(?:^|\/)(?:cypress|e2e|playwright)(?:\/|$)/i;
export const E2E_RUNTIME = /@playwright\/test|from\s+['"]cypress['"]|\bcy\.\w+\(/;

/**
 * Nur Tests, die der scoped Jest-/Vitest-/Mocha-Ausführung als Symbolorakel dienen können.
 * Cypress-/Playwright-Specs und E2E-Helfer bleiben S4 vorbehalten.
 */
export function isExecutableScopedTest(relativePath: string, source: string): boolean {
  const portable = relativePath.split(path.sep).join("/");
  if (!UNIT_TEST_FILE.test(portable) && !DIRECT_TEST_DIRECTORY.test(portable)) return false;
  return !E2E_DIRECTORY.test(portable) && !E2E_RUNTIME.test(source);
}
