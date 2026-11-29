import assert from "node:assert/strict";
import { test } from "vitest";
import { dynamicImportSpecs } from "./provisioning.js";

test("dynamicImportSpecs liest nur import() mit Literal, in SFC nur aus <script>", () => {
  const code = [
    "import x from 'statisch'",
    "// import('kommentar')",
    "async function lade() { const k = await import('katex'); return import(`remark-math`) }",
    "const s = 'import(\"string\")'",
    "const dyn = (n: string) => import(n)",
    "",
  ].join("\n");
  assert.deepEqual(dynamicImportSpecs(code, "a.ts"), ["katex", "remark-math"]);
  const sfc =
    "<template><div>import('nein')</div></template>\n<script setup lang=\"ts\">\nconst m = () => import('mermaid')\n</script>\n";
  assert.deepEqual(dynamicImportSpecs(sfc, "A.vue"), ["mermaid"]);
});
