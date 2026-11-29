import assert from "node:assert/strict";
import { test } from "vitest";
import { fatalErrorExcerpt } from "./error-excerpt.js";

function vueWarnNoise(blocks: number): string {
  return Array.from(
    { length: blocks },
    (_, index) =>
      `[Vue warn]: Failed to resolve component: custom-widget-${index}\n` +
      `  If this is a native custom element, make sure to exclude it from component resolution.\n` +
      `  at <RancherApp id="${index}" >\n`,
  ).join("\n");
}

test("hebt den fatalen Fehler aus einer von Warnungen gefluteten Ausgabe", () => {
  const noise = vueWarnNoise(1200);
  assert.ok(noise.length > 120_000);
  const output =
    `${noise}\n` +
    "TypeError: Cannot read properties of undefined (reading 'canList')\n" +
    "    at Proxy.render (/app/src/components/Resource.vue:42:19)\n" +
    "    at renderComponentRoot (/app/node_modules/@vue/runtime-core/dist/runtime-core.js:895:44)\n" +
    "    at ReactiveEffect.componentUpdateFn (/app/node_modules/@vue/runtime-core/dist/runtime-core.js:5290:57)\n" +
    "    at ReactiveEffect.run (/app/node_modules/@vue/reactivity/dist/reactivity.js:185:25)\n";
  const excerpt = fatalErrorExcerpt(output);
  assert.ok(excerpt.length <= 6000);
  assert.match(excerpt, /Cannot read properties of undefined \(reading 'canList'\)/);
  assert.match(excerpt, /at ReactiveEffect\.run/);
});

test("faellt ohne erkannten Fehler auf den Praefix zurueck", () => {
  const output = vueWarnNoise(400);
  assert.equal(fatalErrorExcerpt(output), output.slice(0, 6000));
});

test("waehlt bei mehreren Fehlerbloecken den letzten", () => {
  const output =
    "Error: erster Fehler\n" +
    "    at first (/app/a.js:1:1)\n" +
    `${vueWarnNoise(600)}\n` +
    "ReferenceError: zweiter Fehler\n" +
    "    at second (/app/b.js:2:2)\n";
  const block = fatalErrorExcerpt(output).split("\n…\n")[1];
  assert.match(block, /ReferenceError: zweiter Fehler/);
  assert.doesNotMatch(block, /at first/);
});

test("erkennt den Speicherfehler der WebAssembly-Instanziierung", () => {
  const output =
    `${vueWarnNoise(600)}\n` +
    "RangeError [Error]: WebAssembly.instantiate(): Out of memory: wasm memory\n" +
    "    at wasm (/app/node_modules/vitest/dist/worker.js:10:5)\n";
  const excerpt = fatalErrorExcerpt(output);
  assert.match(excerpt, /RangeError \[Error\]: WebAssembly\.instantiate\(\): Out of memory/);
});

test("nimmt einen Runner-Fehlerkopf mit Fehlertext als Blockstart", () => {
  const output =
    `${vueWarnNoise(600)}\n` +
    "● Test suite failed to run\n" +
    "\n" +
    "  Configuration error: Could not locate module @radial-color-picker/color-wheel\n";
  const excerpt = fatalErrorExcerpt(output);
  assert.match(excerpt, /● Test suite failed to run/);
  assert.match(excerpt, /Could not locate module @radial-color-picker\/color-wheel/);
});

test("nimmt den Runner-Kopf als Kontext vor den Fehler", () => {
  const output =
    `${vueWarnNoise(600)}\n` +
    " FAIL  src/components/Resource.spec.ts [ src/components/Resource.spec.ts ]\n" +
    "Error: Cannot find module '@radial-color-picker/color-wheel'\n" +
    "    at loadModule (/app/node_modules/vite-node/client.js:12:9)\n";
  const excerpt = fatalErrorExcerpt(output);
  assert.match(excerpt, /FAIL {2}src\/components\/Resource\.spec\.ts/);
  assert.match(excerpt, /Cannot find module '@radial-color-picker\/color-wheel'/);
});

test("hebt die TS-Diagnose aus einer von Asset-Listen gefluteten Build-Ausgabe", () => {
  const noise = Array.from(
    { length: 120 },
    (_, index) =>
      `asset static/js/chunk-${index}.js 184 KiB [emitted] [minimized] (name: chunk-${index})\n` +
      `Deprecation Warning: Using / for division outside of calc() is deprecated ` +
      `(src/styles/_mixins-${index}.scss 12:7)`,
  ).join("\n");
  assert.ok(noise.length > 8000);
  const output =
    `${noise}\n` +
    "ERROR in ./src/components/Box/Box.tsx\n" +
    "Module build failed (from ./node_modules/ts-loader/index.js):\n" +
    "src/components/Box/Box.tsx(12,3): error TS2322: Type 'string' is not assignable to type 'number'.\n";

  const excerpt = fatalErrorExcerpt(output, 6000);

  assert.ok(excerpt.includes("error TS2322"));
  assert.ok(excerpt.includes("ERROR in ./src/components/Box/Box.tsx"));
  assert.ok(excerpt.length <= 6000);
});

test("behaelt den Ausgabeanfang, wenn er bis an den letzten Fehlerblock reicht", () => {
  const output = [
    " ERROR  Failed to compile with 2 errors",
    "",
    "[eslint]",
    "  76:25  error  Use an object spread instead of `Object.assign`  prefer-object-spread",
    "Failed to resolve loader: @intlify/vue-i18n-loader",
    "",
    "  When setting `useBuiltIns: 'usage'`, polyfills are automatically imported when needed.",
    " ERROR  Error: Build failed with errors.",
    "Error: Build failed with errors.",
    "    at build (/work/node_modules/@vue/cli-service/lib/commands/build/index.js:207:23)",
  ].join("\n");
  const excerpt = fatalErrorExcerpt(output);
  assert.match(excerpt, /prefer-object-spread/);
  assert.match(excerpt, /Failed to resolve loader/);
  assert.match(excerpt, /Build failed with errors/);
});
