import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import { loadBundle } from "./bundle.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const CLOSURE = {
  "src/entry.ts": "export const entry = 1;\n",
  "src/resources/index.ts": "export const resources = 1;\n",
  "src/resources/Img/Img.ts": "import { resources } from '../';\nexport const img = resources;\n",
  "src/types/index.ts": "export type T = number;\n",
  "src/utils/index.ts": "export const u = 1;\n",
};

function makeBundle(targetFramework = "react", closure: Record<string, string> = CLOSURE) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-resolve-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "tests"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "meta.json"),
    JSON.stringify({
      sourceFramework: targetFramework === "react" ? "vue" : "react",
      targetFramework,
      stufe: "S1",
      aliases: [{ prefix: "@utils", target: "src/utils" }],
    }),
  );
  fs.writeFileSync(
    path.join(root, "entry.json"),
    JSON.stringify({ file: "src/entry.ts", symbol: "entry" }),
  );
  for (const [rel, content] of Object.entries(closure)) {
    const abs = path.join(root, "closure", rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return loadBundle(root);
}

test("Verzeichnis-Specifier lösen auf die Index-Datei auf", () => {
  const ctx = makeBundle();
  const from = "src/resources/Img/Img.ts";

  assert.equal(ctx.resolveTargetRel("../", from), "src/resources/index.ts");
  assert.equal(ctx.resolveTargetRel("../../types/", from), "src/types/index.ts");
  assert.equal(ctx.resolveTargetRel("@utils", from), "src/utils/index.ts");
});

test("Verzeichnis-Specifier auf eine index.vue werden zum expliziten Index-Pfad", () => {
  const ctx = makeBundle("vue", {
    "src/entry.tsx": "export const entry = 1;\n",
    "src/types/index.tsx": "export const T = 1;\n",
    "src/lib/a.ts": "import { T } from '../types/';\nexport const a = T;\n",
  });
  const out = ctx.rewriteImports("import { T } from '../types/';\n", "src/lib/a.ts");
  assert.equal(out, "import { T } from '../types/index.vue';\n");
});
