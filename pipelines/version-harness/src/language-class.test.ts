import assert from "node:assert/strict";
import { test } from "vitest";
import { combineLanguages, implementationLanguage, symbolLanguage } from "./language-class.js";

test("klassifiziert normale TypeScript- und JavaScript-Dateien", () => {
  assert.equal(implementationLanguage("src/a.tsx", ""), "ts");
  assert.equal(implementationLanguage("src/a.mjs", ""), "js");
});

test("klassifiziert Vue-SFCs anhand aller Script-Blöcke", () => {
  assert.equal(implementationLanguage("A.vue", '<script setup lang="ts">'), "ts");
  assert.equal(implementationLanguage("A.vue", "<template><div /></template>"), "js");
  assert.equal(
    implementationLanguage("A.vue", '<script lang="ts"></script><script setup></script>'),
    "mixed",
  );
});

test("kombiniert Closure und historische Stände konservativ", () => {
  assert.equal(combineLanguages(["ts", "ts"]), "ts");
  assert.equal(combineLanguages(["js", "ts"]), "mixed");
  assert.equal(symbolLanguage("js", "ts"), "mixed");
  assert.equal(symbolLanguage("js", "js"), "js");
});
