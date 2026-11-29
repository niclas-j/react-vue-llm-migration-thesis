import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { setupCallsAutoUnmount } from "./testport-lint.js";

test("setupCallsAutoUnmount liest die in der Vitest-Konfiguration eingebundenen Setup-Dateien", () => {
  const scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "lint-setup-"));
  try {
    fs.mkdirSync(path.join(scaffold, "src/__harness__"), { recursive: true });
    fs.writeFileSync(
      path.join(scaffold, "vite.config.ts"),
      `export default { test: { setupFiles: ["./src/__harness__/setup.ts"] } };\n`,
    );
    fs.writeFileSync(path.join(scaffold, "src/__harness__/setup.ts"), "import 'x';\n");
    assert.equal(setupCallsAutoUnmount(scaffold), false);
    fs.writeFileSync(
      path.join(scaffold, "src/__harness__/setup.ts"),
      "import { enableAutoUnmount } from '@vue/test-utils';\nenableAutoUnmount(afterEach);\n",
    );
    assert.equal(setupCallsAutoUnmount(scaffold), true);
  } finally {
    fs.rmSync(scaffold, { recursive: true, force: true });
  }
});
