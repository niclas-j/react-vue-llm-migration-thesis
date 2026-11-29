import { strict as assert } from "node:assert";
import { test } from "vitest";
import { rewriteImportExtensions } from "./import-rewrite.js";

const vueTargets = new Set(["src/components/FourOhFour.vue", "src/components/index.ts"]);

test("ergänzt .vue an einem Barrel-Re-Export", () => {
  const result = rewriteImportExtensions(
    'export { default } from "./FourOhFour";\n',
    "src/components/index.ts",
    vueTargets,
    "vue",
  );
  assert.equal(result.content, 'export { default } from "./FourOhFour.vue";\n');
  assert.deepEqual(result.rewrites, [
    { file: "src/components/index.ts", from: "./FourOhFour", to: "./FourOhFour.vue" },
  ]);
});

test("ersetzt eine .tsx-Endung durch .vue", () => {
  const result = rewriteImportExtensions(
    'import Card from "./Card.tsx";\n',
    "src/App.vue",
    new Set(["src/Card.vue"]),
    "vue",
  );
  assert.equal(result.content, 'import Card from "./Card.vue";\n');
});

test("löst .vue-Importe bei Ziel react auf die extensionslose Form auf", () => {
  const result = rewriteImportExtensions(
    'import X from "./X.vue";\n',
    "src/App.tsx",
    new Set(["src/X.tsx"]),
    "react",
  );
  assert.equal(result.content, 'import X from "./X";\n');
  assert.deepEqual(result.rewrites, [{ file: "src/App.tsx", from: "./X.vue", to: "./X" }]);
});

test("lässt einen auflösbaren Importspezifizierer unverändert", () => {
  const source = 'import { fmt } from "./Y";\n';
  const result = rewriteImportExtensions(source, "src/App.vue", new Set(["src/Y.ts"]), "vue");
  assert.equal(result.content, source);
  assert.deepEqual(result.rewrites, []);
});

test("lässt mehrdeutige Fälle unverändert", () => {
  const source = 'import X from "./X";\n';
  const result = rewriteImportExtensions(
    source,
    "src/App.vue",
    new Set(["src/X.vue", "src/X.ts"]),
    "vue",
  );
  assert.equal(result.content, source);

  const indexAmbiguous = rewriteImportExtensions(
    source,
    "src/App.vue",
    new Set(["src/X.vue", "src/X/index.vue"]),
    "vue",
  );
  assert.equal(indexAmbiguous.content, source);
});

test("trifft die index-Variante eindeutig", () => {
  const result = rewriteImportExtensions(
    'import X from "./X";\n',
    "src/App.vue",
    new Set(["src/X/index.vue"]),
    "vue",
  );
  assert.equal(result.content, 'import X from "./X/index.vue";\n');
});

test("lässt Alias- und Paketimporte unverändert", () => {
  const source = 'import "~icons/foo";\nimport React from "react";\nimport "@/X";\n';
  const result = rewriteImportExtensions(
    source,
    "src/App.tsx",
    new Set(["src/X.tsx", "icons/foo.vue"]),
    "vue",
  );
  assert.equal(result.content, source);
  assert.deepEqual(result.rewrites, []);
});

test("behandelt ../-Pfade", () => {
  const result = rewriteImportExtensions(
    'import Card from "../ui/Card";\nimport("../ui/Modal");\n',
    "src/views/Home.vue",
    new Set(["src/ui/Card.vue", "src/ui/Modal.vue"]),
    "vue",
  );
  assert.equal(result.content, 'import Card from "../ui/Card.vue";\nimport("../ui/Modal.vue");\n');
  assert.equal(result.rewrites.length, 2);
});

test("lässt nicht auflösbare Spezifizierer unverändert", () => {
  const source = 'import X from "./Fehlt";\n';
  const result = rewriteImportExtensions(source, "src/App.vue", new Set(["src/Y.vue"]), "vue");
  assert.equal(result.content, source);
});
