import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MigrationTaskManifest } from "../../experiment-core/src/index.js";
import { applyTestsOnlyStubs, entryTargetPaths, testsOnlyStub } from "./tests-only-stub.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function workspace(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tests-only-stub-"));
  roots.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

describe("tests-only-Stub", () => {
  it("wählt die Kommentarsyntax nach Dateiendung und endet mit Zeilenumbruch", () => {
    const text =
      "[tests-only] Quelltext entfernt — implementiere diese Datei anhand der sichtbaren Tests neu.";

    for (const file of ["src/Widget.vue", "src/index.html"]) {
      expect(testsOnlyStub(file)).toBe(`<!-- ${text} -->\n`);
    }
    for (const file of ["src/a.css", "src/a.scss", "src/a.less"]) {
      expect(testsOnlyStub(file)).toBe(`/* ${text} */\n`);
    }
    for (const file of [
      "src/a.ts",
      "src/a.tsx",
      "src/a.js",
      "src/a.jsx",
      "src/a.mjs",
      "src/a.cjs",
    ]) {
      expect(testsOnlyStub(file)).toBe(`// ${text}\n`);
    }
    expect(testsOnlyStub("src/OHNE_ENDUNG")).toBe(`// ${text}\n`);
    expect(testsOnlyStub("src/Widget.VUE")).toBe(`<!-- ${text} -->\n`);
  });

  it("ersetzt nur die Entry-Dateien und lässt die Closure unberührt", () => {
    const root = workspace({
      "src/Widget.vue": "<template><div/></template>\n",
      "src/helper.ts": "export const helper = () => 1;\n",
      "test/widget.test.ts": "test('w', () => {});\n",
    });
    const task = {
      entry: { targetPath: "src/Widget.vue" },
      sourceFiles: [
        { path: "sources/x/src/Widget.vue", targetPath: "src/Widget.vue", role: "entry" },
        { path: "sources/x/src/helper.ts", targetPath: "src/helper.ts", role: "closure" },
      ],
    } as MigrationTaskManifest;

    expect(applyTestsOnlyStubs(root, task)).toEqual(["src/Widget.vue"]);
    expect(fs.readFileSync(path.join(root, "src/Widget.vue"), "utf8")).toBe(
      testsOnlyStub("src/Widget.vue"),
    );
    expect(fs.readFileSync(path.join(root, "src/helper.ts"), "utf8")).toBe(
      "export const helper = () => 1;\n",
    );
    expect(fs.readFileSync(path.join(root, "test/widget.test.ts"), "utf8")).toBe(
      "test('w', () => {});\n",
    );
  });

  it("überschreibt auch read-only Entry-Dateien (Kopien aus dem Datensatz-Image)", () => {
    const root = workspace({ "src/Widget.vue": "<template><div/></template>\n" });
    fs.chmodSync(path.join(root, "src/Widget.vue"), 0o444);
    const task = {
      entry: { targetPath: "src/Widget.vue" },
      sourceFiles: [{ targetPath: "src/Widget.vue", role: "entry" }],
    } as unknown as MigrationTaskManifest;

    expect(applyTestsOnlyStubs(root, task)).toEqual(["src/Widget.vue"]);
    expect(fs.readFileSync(path.join(root, "src/Widget.vue"), "utf8")).toBe(
      testsOnlyStub("src/Widget.vue"),
    );
  });

  it("fällt ohne Rollenangabe auf die Entry-Deklaration zurück", () => {
    const task = {
      entry: { targetPath: "src/Widget.vue" },
      sourceFiles: [],
    } as unknown as MigrationTaskManifest;

    expect(entryTargetPaths(task)).toEqual(["src/Widget.vue"]);
  });
});
