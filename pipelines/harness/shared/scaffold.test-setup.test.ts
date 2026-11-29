import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import type { BundleContext } from "./bundle.js";
import { writeProjectConfig } from "./scaffold.js";

function schreibe(meta: unknown): string {
  const scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "vite-config-"));
  writeProjectConfig({
    scaffold,
    targetFw: "react",
    aliases: [],
    meta,
  } as unknown as BundleContext);
  return fs.readFileSync(path.join(scaffold, "vite.config.ts"), "utf8");
}

test("übernimmt die Mock-Reset-Flags des Quellrepos in den test-Block", () => {
  const content = schreibe({
    testSetup: { clearMocks: true, mockReset: false, restoreMocks: false },
  });
  assert.match(
    content,
    /test: \{ environment: 'jsdom', globals: true, clearMocks: true, exclude: \[[^\]]*\], css: \{/,
  );
});

test("bleibt ohne testSetup unverändert (Alt-Bündel)", () => {
  const content = schreibe({});
  for (const flag of ["clearMocks", "mockReset", "restoreMocks"])
    assert.equal(content.includes(flag), false);
  assert.match(
    content,
    /test: \{ environment: 'jsdom', globals: true, exclude: \[[^\]]*\], css: \{ modules: \{ classNameStrategy: 'non-scoped' \} \} \},/,
  );
});
