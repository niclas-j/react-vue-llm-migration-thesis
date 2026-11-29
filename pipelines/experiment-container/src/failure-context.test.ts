import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONTEXT_FILES_INTRO,
  FailureContextState,
  INSTALLED_PACKAGES_INTRO,
  PLACEHOLDER_MODULES_INTRO,
  STUBBED_PACKAGES_INTRO,
  extractFailureReferences,
  failureContextBlock,
  installedPackages,
  renderInstalledPackagesBlock,
} from "./failure-context.js";

function workspace(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "failure-context-"));
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  return root;
}

const numbered = (count: number) =>
  `${Array.from({ length: count }, (_, i) => `const z${i + 1} = ${i + 1};`).join("\n")}\n`;

describe("extractFailureReferences", () => {
  it("erkennt tsc-, Stack-, Vite- und typeof-import-Verweise in Reihenfolge des Auftretens", () => {
    const ws = workspace({
      "pkg/src/a.ts": "a\n",
      "pkg/src/types/index.ts": "t\n",
      "pkg/lib/Icon.tsx": "i\n",
      "pkg/src/b.ts": "b\n",
    });
    const text = [
      `src/a.ts(5,55): error TS2339: Property 'x' does not exist on type 'typeof import("${ws}/pkg/src/types/index")'.`,
      `${ws}/pkg/lib/x.test.tsx: Error: Failed to resolve import "lucide-vue-next" from "lib/Icon.tsx". Does the file exist?`,
      `Fehlerort: src/b.ts:12: expected 1`,
      `src/fehlt.ts(1,1): error TS1005`,
      `${ws}/../ausserhalb.ts:3`,
    ].join("\n");
    expect(extractFailureReferences(text, ws, "pkg")).toEqual([
      { path: "pkg/src/a.ts", line: 5 },
      { path: "pkg/src/types/index.ts", line: null },
      { path: "pkg/lib/Icon.tsx", line: null, specifier: "lucide-vue-next" },
      { path: "pkg/src/b.ts", line: 12 },
    ]);
  });
});

describe("failureContextBlock", () => {
  it("zeigt kurze Dateien ganz, lange als ±40-Zeilen-Fenster, nie Ausgeschlossenes oder node_modules", () => {
    const ws = workspace({
      "src/kurz.ts": numbered(10),
      "src/lang.ts": numbered(500),
      "src/loesung.ts": numbered(5),
      "node_modules/x/index.ts": numbered(5),
    });
    const block = failureContextBlock({
      text: "src/kurz.ts(3,1): e\nsrc/lang.ts(250,1): e\nsrc/loesung.ts(1,1): e\nnode_modules/x/index.ts(1,1): e",
      workspace: ws,
      packageRoot: ".",
      excluded: new Set(["src/loesung.ts"]),
      state: new FailureContextState(),
    });
    expect(block.files).toEqual([
      { path: "src/kurz.ts", from: 1, to: 10 },
      { path: "src/lang.ts", from: 210, to: 290 },
    ]);
    expect(block.text.startsWith(CONTEXT_FILES_INTRO)).toBe(true);
    expect(block.text).toContain("### src/kurz.ts (vollständig, 10 Zeilen)");
    expect(block.text).toContain("### src/lang.ts (Zeilen 210–290 von 500)");
    expect(block.text).toContain("250| const z250 = 250;");
    expect(block.text).not.toContain("z291");
    expect(block.text).not.toContain("loesung");
    expect(block.packageList).toBe(false);
  });

  it("verschmilzt überlappende Fenster und zentriert ohne Zeile auf den Spezifizierer", () => {
    const lines = numbered(400).split("\n");
    lines[299] = 'import { X } from "lucide-vue-next";';
    const ws = workspace({ "src/lang.ts": lines.join("\n") });
    const block = failureContextBlock({
      text: 'src/lang.ts:100:2\nsrc/lang.ts:150\nFailed to resolve import "lucide-vue-next" from "src/lang.ts"',
      workspace: ws,
      packageRoot: ".",
      excluded: new Set(),
      state: new FailureContextState(),
    });
    expect(block.files).toEqual([
      { path: "src/lang.ts", from: 60, to: 190 },
      { path: "src/lang.ts", from: 260, to: 340 },
    ]);
  });

  it("zeigt eine Datei je Gespräch einmal und erneut erst nach Änderung", () => {
    const ws = workspace({ "src/a.ts": numbered(5) });
    const state = new FailureContextState();
    const run = () =>
      failureContextBlock({
        text: "src/a.ts(2,1): e",
        workspace: ws,
        packageRoot: ".",
        excluded: new Set(),
        state,
      });
    expect(run().files).toHaveLength(1);
    expect(run()).toEqual({ text: "", files: [], omitted: [], packageList: false });
    fs.appendFileSync(path.join(ws, "src/a.ts"), "export {};\n");
    expect(run().files).toEqual([{ path: "src/a.ts", from: 1, to: 6 }]);
  });

  it("hält den Zeichendeckel ein, nennt Ausgelassenes und zeigt es später nach", () => {
    const ws = workspace({ "src/a.ts": numbered(150), "src/b.ts": numbered(150) });
    const state = new FailureContextState();
    const options = {
      text: "src/a.ts(1,1): e\nsrc/b.ts(1,1): e",
      workspace: ws,
      packageRoot: ".",
      excluded: new Set<string>(),
      state,
      charLimit: 4500,
    };
    const first = failureContextBlock(options);
    expect(first.files.map((file) => file.path)).toEqual(["src/a.ts"]);
    expect(first.omitted).toEqual(["src/b.ts"]);
    expect(first.text).toContain("Wegen des Umfangs hier nicht gezeigt: src/b.ts");
    expect(first.text.length).toBeLessThan(4500 + 200);
    const second = failureContextBlock(options);
    expect(second.files.map((file) => file.path)).toEqual(["src/b.ts"]);
  });

  it("listet bei Modul-nicht-gefunden die auflösbaren Pakete einmal je Gespräch", () => {
    const ws = workspace({
      "pkg/package.json": JSON.stringify({
        dependencies: { vue: "^3", fehlt: "1" },
        devDependencies: { vitest: "^2" },
      }),
      "pkg/node_modules/vue/package.json": JSON.stringify({ version: "3.5.1" }),
      "node_modules/vitest/package.json": JSON.stringify({ version: "2.1.0" }),
    });
    expect(installedPackages(ws, "pkg")).toEqual([
      { name: "vitest", version: "2.1.0" },
      { name: "vue", version: "3.5.1" },
    ]);
    const state = new FailureContextState();
    const options = {
      text: "src/x.ts(1,1): error TS2307: Cannot find module '@stitches/react'",
      workspace: ws,
      packageRoot: "pkg",
      excluded: new Set<string>(),
      state,
    };
    const first = failureContextBlock(options);
    expect(first.packageList).toBe(true);
    expect(first.text).toBe(`${INSTALLED_PACKAGES_INTRO}\n- vitest 2.1.0\n- vue 3.5.1\n\n`);
    expect(failureContextBlock(options).text).toBe("");
  });
});

describe("renderInstalledPackagesBlock", () => {
  it("lists the packages under the intro of the failure context and ends with a blank line", () => {
    expect(
      renderInstalledPackagesBlock([
        { name: "vitest", version: "1.6.0" },
        { name: "vue", version: "3.4.0" },
      ]),
    ).toBe(`${INSTALLED_PACKAGES_INTRO}\n- vitest 1.6.0\n- vue 3.4.0\n\n`);
  });

  it("is empty without a resolvable package", () => {
    expect(renderInstalledPackagesBlock([])).toBe("");
  });

  const installed = [{ name: "vue", version: "3.4.0" }];
  const list = `${INSTALLED_PACKAGES_INTRO}\n- vue 3.4.0`;

  it("appends a paragraph per non-empty stub list before the trailing blank line", () => {
    expect(
      renderInstalledPackagesBlock(installed, {
        packages: ["*.less", "@mantine/core"],
        modules: [],
      }),
    ).toBe(`${list}\n\n${STUBBED_PACKAGES_INTRO} *.less, @mantine/core\n\n`);
    expect(renderInstalledPackagesBlock(installed, { packages: [], modules: ["src/api.ts"] })).toBe(
      `${list}\n\n${PLACEHOLDER_MODULES_INTRO} src/api.ts\n\n`,
    );
    expect(
      renderInstalledPackagesBlock(installed, {
        packages: ["@mantine/core"],
        modules: ["src/api.ts", "src/store.ts"],
      }),
    ).toBe(
      `${list}\n\n${STUBBED_PACKAGES_INTRO} @mantine/core\n\n${PLACEHOLDER_MODULES_INTRO} src/api.ts, src/store.ts\n\n`,
    );
  });

  it("is byte-identical to the block without the switch when both stub lists are empty", () => {
    const empty = { packages: [], modules: [] };
    expect(renderInstalledPackagesBlock(installed, empty)).toBe(
      renderInstalledPackagesBlock(installed),
    );
    expect(renderInstalledPackagesBlock([], empty)).toBe("");
  });

  it("renders the stub paragraphs without a resolvable package", () => {
    expect(renderInstalledPackagesBlock([], { packages: ["@mantine/core"], modules: [] })).toBe(
      `${INSTALLED_PACKAGES_INTRO}\n(keine)\n\n${STUBBED_PACKAGES_INTRO} @mantine/core\n\n`,
    );
  });
});
