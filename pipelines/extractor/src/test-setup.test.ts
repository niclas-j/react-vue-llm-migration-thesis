import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { detectTestSetup } from "./test-setup.js";

const roots: string[] = [];

function repository(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ma-test-setup-"));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

test("erkennt clearAllMocks aus der über setupFiles referenzierten Setup-Datei", () => {
  const root = repository({
    "vitest.config.mts": `export default { test: { setupFiles: './vitest.setup.tsx' } };\n`,
    "vitest.setup.tsx": `import { beforeEach, vi } from 'vitest';\nbeforeEach(() => {\n  vi.clearAllMocks();\n});\n`,
  });
  const setup = detectTestSetup(root);
  assert.equal(setup.clearMocks, true);
  assert.equal(setup.mockReset, false);
  assert.equal(setup.restoreMocks, false);
  assert.deepEqual(setup.sources, ["vitest.setup.tsx"]);
});

test("erkennt clearMocks aus dem jest-Feld der package.json", () => {
  const root = repository({
    "package.json": JSON.stringify({ name: "fixture", jest: { clearMocks: true } }),
  });
  const setup = detectTestSetup(root);
  assert.equal(setup.clearMocks, true);
  assert.equal(setup.mockReset, false);
  assert.deepEqual(setup.sources, ["package.json"]);
});

test("meldet ohne Konfiguration und ohne Setup-Datei keine Flags", () => {
  const root = repository({ "package.json": JSON.stringify({ name: "fixture" }) });
  const setup = detectTestSetup(root);
  assert.deepEqual(setup, {
    clearMocks: false,
    mockReset: false,
    restoreMocks: false,
    sources: [],
  });
});

test("zählt Reset-Aufrufe außerhalb von beforeEach/afterEach nicht", () => {
  const root = repository({
    "vitest.setup.ts": `it('x', () => {\n  vi.resetAllMocks();\n});\n`,
  });
  assert.equal(detectTestSetup(root).mockReset, false);
});

test("berücksichtigt den Workspace-Root eines Monorepos", () => {
  const root = repository({
    "packages/app/vitest.config.ts": `export default { test: { restoreMocks: true } };\n`,
  });
  const setup = detectTestSetup(root, path.join(root, "packages/app"));
  assert.equal(setup.restoreMocks, true);
  assert.deepEqual(setup.sources, ["packages/app/vitest.config.ts"]);
});
