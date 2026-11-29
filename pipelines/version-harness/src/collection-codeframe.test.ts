import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { formatCollectionDiagnostic, locateCodeframe } from "./run.js";

// Konsolenausgabe von Vitest 2.1.9 mit @vitejs/plugin-vue 5.2.4 (Probe zweier SFC-Parsefehler);
// der JSON-Bericht trägt je Suite nur die erste Meldungszeile.
const KONSOLE = `⎯⎯⎯⎯⎯⎯ Failed Suites 2 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  test/Link.test.ts [ test/Link.test.ts ]
SyntaxError: Element is missing end tag.
1  |  // helper
2  |  export type X = Array<number>
   |                        ^
3  |  export const a: Array<number> = [1]
4  |  
⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯

 FAIL  test/p.test.ts [ test/p.test.ts ]
SyntaxError: Tags with side effect (<script> and <style>) are ignored in client component templates.
3  |  </script>
4  |  <template>
5  |    <div><style>{{ css }}</style></div>
   |          ^
6  |  </template>
7  |  
⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/2]⎯
`;

function baum(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codeframe-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.mkdirSync(path.join(root, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "src", "createElements.vue"),
    "// helper\nexport type X = Array<number>\nexport const a: Array<number> = [1]\n",
  );
  fs.writeFileSync(
    path.join(root, "src", "P.vue"),
    '<script setup lang="ts">\nconst css = ""\n</script>\n<template>\n  <div><style>{{ css }}</style></div>\n</template>\n',
  );
  fs.writeFileSync(path.join(root, "node_modules", "x", "createElements.vue"), "// helper\n");
  return root;
}

test("reicht bei SFC-Parsefehlern Codeframe und per Frame ermittelte Datei weiter", () => {
  const root = baum();
  const link = formatCollectionDiagnostic(
    path.join(root, "test", "Link.test.ts"),
    "Element is missing end tag.",
    KONSOLE,
    root,
  );
  assert.ok(
    link.startsWith(`${path.join(root, "test", "Link.test.ts")}: Element is missing end tag.`),
  );
  assert.match(link, /Datei \(per Codeframe ermittelt\): src\/createElements\.vue:2/);
  assert.match(link, /2 {2}\| {2}export type X = Array<number>/);

  const p = formatCollectionDiagnostic(
    path.join(root, "test", "p.test.ts"),
    "Tags with side effect (<script> and <style>) are ignored in client component templates.",
    KONSOLE,
    root,
  );
  assert.doesNotMatch(p, /Element is missing end tag/);
  assert.match(p, /src\/P\.vue:5/);
  assert.match(p, /<div><style>\{\{ css \}\}<\/style><\/div>/);
});

test("Codeframe ohne eindeutige Datei bleibt ohne Dateiangabe, Frame im Bericht wird nicht verdoppelt", () => {
  const root = baum();
  fs.copyFileSync(path.join(root, "src", "P.vue"), path.join(root, "src", "P2.vue"));
  const p = formatCollectionDiagnostic(
    path.join(root, "test", "p.test.ts"),
    "Tags with side effect (<script> and <style>) are ignored in client component templates.",
    KONSOLE,
    root,
  );
  assert.doesNotMatch(p, /per Codeframe ermittelt/);
  assert.match(p, /5 {2}\| {4}<div>/);

  const imBericht = formatCollectionDiagnostic(
    path.join(root, "test", "Link.test.ts"),
    "Element is missing end tag.\n1  |  // helper\n2  |  export type X = Array<number>",
    KONSOLE,
    root,
  );
  assert.equal(imBericht.match(/export type X/g)?.length, 1);
});

test("locateCodeframe ignoriert node_modules und verlangt alle Frame-Zeilen", () => {
  const root = baum();
  // Die gleichlautende Datei unter node_modules zählt nicht, sonst wäre der Treffer mehrdeutig.
  assert.equal(locateCodeframe(["1  |  // helper"], root), "src/createElements.vue:1");
  assert.equal(locateCodeframe(["1  |  // helper", "2  |  anders"], root), null);
  assert.equal(
    locateCodeframe(["1  |  // helper", "2  |  export type X = Array<number>", "   |  ^"], root),
    "src/createElements.vue:2",
  );
});

// Vitest console output for a runtime error while a test file loads a module.
const LOAD_ERROR_CONSOLE = `⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  src/flex/__tests__/flex.test.ts [ src/flex/__tests__/flex.test.ts ]
TypeError: Cannot set properties of undefined (setting 'default')
 ❯ Object.<anonymous> node_modules/@tarojs/taro/index.js:9:24
      7|
      8| module.exports = taro
      9| module.exports.default = module.
       |                        ^

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯
`;
const LOAD_ERROR_FILE = "/work/src/flex/__tests__/flex.test.ts";
const LOAD_ERROR_MESSAGE = "Cannot set properties of undefined (setting 'default')";

test("collection error location off: runtime load error keeps the bare message", () => {
  const expected = `${LOAD_ERROR_FILE}: ${LOAD_ERROR_MESSAGE}`;
  assert.equal(
    formatCollectionDiagnostic(LOAD_ERROR_FILE, LOAD_ERROR_MESSAGE, LOAD_ERROR_CONSOLE),
    expected,
  );
  assert.equal(
    formatCollectionDiagnostic(LOAD_ERROR_FILE, LOAD_ERROR_MESSAGE, LOAD_ERROR_CONSOLE, undefined, {
      location: false,
    }),
    expected,
  );
});

test("collection error location on: names the stack location and the code frame", () => {
  const diagnostic = formatCollectionDiagnostic(
    LOAD_ERROR_FILE,
    LOAD_ERROR_MESSAGE,
    LOAD_ERROR_CONSOLE,
    undefined,
    { location: true },
  );
  assert.equal(
    diagnostic,
    [
      `${LOAD_ERROR_FILE}: ${LOAD_ERROR_MESSAGE}`,
      "❯ Object.<anonymous> node_modules/@tarojs/taro/index.js:9:24",
      "      7|",
      "      8| module.exports = taro",
      "      9| module.exports.default = module.",
      "       |                        ^",
    ].join("\n"),
  );
  assert.match(diagnostic, /node_modules\/@tarojs\/taro\/index\.js:9:24/);
  assert.match(diagnostic, /9\| module\.exports\.default/);
});

test("collection error location on: skips what the report already shows and caps the stack", () => {
  const stack = Array.from({ length: 10 }, (_, i) => ` ❯ f${i} node_modules/m/i.js:${i + 1}:1`);
  const console = LOAD_ERROR_CONSOLE.replace(
    " ❯ Object.<anonymous> node_modules/@tarojs/taro/index.js:9:24\n",
    `${stack.join("\n")}\n`,
  );
  const capped = formatCollectionDiagnostic(
    LOAD_ERROR_FILE,
    LOAD_ERROR_MESSAGE,
    console,
    undefined,
    { location: true },
  );
  assert.match(capped, /f7 node_modules/);
  assert.doesNotMatch(capped, /f8 node_modules/);
  assert.match(capped, /9\| module\.exports\.default/);

  const shown = formatCollectionDiagnostic(
    LOAD_ERROR_FILE,
    `${LOAD_ERROR_MESSAGE}\n❯ Object.<anonymous> node_modules/@tarojs/taro/index.js:9:24\n9| module.exports.default = module.`,
    LOAD_ERROR_CONSOLE,
    undefined,
    { location: true },
  );
  assert.equal(shown.match(/taro\/index\.js:9:24/g)?.length, 1);
  assert.equal(shown.match(/module\.exports\.default/g)?.length, 1);
});

test("collection error location on: SFC parse errors report exactly as with the option off", () => {
  const root = baum();
  for (const [file, message] of [
    ["Link.test.ts", "Element is missing end tag."],
    [
      "p.test.ts",
      "Tags with side effect (<script> and <style>) are ignored in client component templates.",
    ],
  ]) {
    const name = path.join(root, "test", file);
    assert.equal(
      formatCollectionDiagnostic(name, message, KONSOLE, root, { location: true }),
      formatCollectionDiagnostic(name, message, KONSOLE, root),
    );
  }
});
