import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import type { BundleContext } from "./bundle.js";
import { writeAmbientDts } from "./scaffold.js";

function schreibe(meta: unknown): string {
  const scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "ambient-dts-"));
  writeAmbientDts({ scaffold, meta } as unknown as BundleContext);
  return fs.readFileSync(path.join(scaffold, "src/styles.d.ts"), "utf8");
}

test("referenziert die Ambient-Typpakete des Quellrepos vor vitest/globals", () => {
  const content = schreibe({ ambientTypePackages: ["@dcloudio/types"] });
  assert.equal(
    content.startsWith(
      `/// <reference types="@dcloudio/types" />\n/// <reference types="vitest/globals" />\n`,
    ),
    true,
  );
});

test("bleibt ohne das Feld unverändert (Alt-Bündel)", () => {
  const ohneFeld = schreibe({});
  assert.equal(ohneFeld.startsWith(`/// <reference types="vitest/globals" />\n`), true);
  assert.equal(schreibe({ ambientTypePackages: "kaputt" }), ohneFeld);
});

test("übernimmt Kurzdeklarationen der Quell-.d.ts aus dem Test-Setup-Transfer", () => {
  const content = schreibe({
    testSetup: {
      transfer: {
        schemaVersion: "test-setup-transfer-v1",
        ambientModules: [{ spec: "katex/dist/contrib/mhchem.mjs", file: "src/vite-env.d.ts" }],
      },
    },
  });
  assert.match(content, /\ndeclare module "katex\/dist\/contrib\/mhchem\.mjs";\n$/);
  assert.doesNotMatch(schreibe({}), /mhchem/);
});
