import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLOSURE_IMPORTS_LINE_CAP,
  type ClosureImportMode,
  exportedNames,
  renderClosureImportsBlock,
  scanClosureImports,
} from "./closure-imports.js";

/** Ein Containerlauf setzt `process.env.TMPDIR` prozessweit um; die früh gemerkte Basis hält die
 *  Wurzeln dieses Tests außerhalb bereits gelöschter Bäume. */
const TEMPORARY_BASE = os.tmpdir();
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function baum(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(TEMPORARY_BASE, "closure-imports-"));
  roots.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

function scan(
  root: string,
  closureFiles: readonly string[],
  testFiles: readonly string[] = [],
  pathPrefix = ".",
  modus: ClosureImportMode = "on",
) {
  return scanClosureImports({ scanRoot: root, pathPrefix, closureFiles, testFiles, modus });
}

describe("scanClosureImports", () => {
  it("erfasst benannte Importe mit Endungsauflösung", () => {
    const root = baum({
      "src/shared.ts": "export const a = 1;\n",
      "src/SelectSingle.vue":
        '<template><div /></template>\n<script lang="ts">\n' +
        'import { ensureElementInViewport, filterOptions as f } from "./shared";\n' +
        "</script>\n",
    });

    const { dateien, eintraege } = scan(root, ["src/shared.ts"]);

    expect(dateien).toBe(1);
    expect(eintraege).toEqual([
      {
        file: "src/SelectSingle.vue",
        target: "src/shared.ts",
        names: ["ensureElementInViewport", "filterOptions"],
        reexport: false,
      },
    ]);
  });

  it("erfasst Default- und Namespace-Importe", () => {
    const root = baum({
      "src/shared.ts": "export default 1;\n",
      "src/a.ts": 'import Shared from "./shared";\n',
      "src/b.ts": 'import * as alles from "./shared";\n',
    });

    const { eintraege } = scan(root, ["src/shared.ts"]);

    expect(eintraege.map((entry) => [entry.file, entry.names])).toEqual([
      ["src/a.ts", ["Shared"]],
      ["src/b.ts", ["*"]],
    ]);
  });

  it("erkennt Re-Exporte und löst den Verzeichnisindex auf", () => {
    const root = baum({
      "src/widget/index.ts": "export const w = 1;\n",
      "src/index.ts": 'export * from "./widget";\nexport { w as v } from "./widget";\n',
    });

    const { eintraege } = scan(root, ["src/widget/index.ts"]);

    expect(eintraege).toEqual([
      {
        file: "src/index.ts",
        target: "src/widget/index.ts",
        names: ["*", "w"],
        reexport: true,
      },
    ]);
  });

  it("ignoriert Alias-Importe und nimmt Closure- und Testdateien aus", () => {
    const root = baum({
      "src/shared.ts": 'import { x } from "./andere";\n',
      "src/andere.ts": "export const x = 1;\n",
      "src/alias.ts": 'import { x } from "@/andere";\n',
      "tests/shared.spec.ts": 'import { x } from "../src/andere";\n',
    });

    const { dateien, eintraege } = scan(
      root,
      ["src/andere.ts", "src/shared.ts"],
      ["tests/shared.spec.ts"],
    );

    expect(dateien).toBe(1);
    expect(eintraege).toEqual([]);
  });

  it("hebt die Pfade über den Präfix in den Namensraum des Task-Manifests", () => {
    const root = baum({
      "src/shared.ts": "export const a = 1;\n",
      "src/nutzer.ts": 'import { a } from "./shared";\n',
    });

    const { eintraege } = scan(root, ["packages/app/src/shared.ts"], [], "packages/app");

    expect(eintraege).toEqual([
      {
        file: "packages/app/src/nutzer.ts",
        target: "packages/app/src/shared.ts",
        names: ["a"],
        reexport: false,
      },
    ]);
  });

  it("überspringt node_modules und dist", () => {
    const root = baum({
      "src/shared.ts": "export const a = 1;\n",
      "node_modules/paket/index.js": 'import { a } from "../../src/shared";\n',
      "dist/bundle.js": 'import { a } from "../src/shared";\n',
    });

    expect(scan(root, ["src/shared.ts"])).toEqual({ dateien: 0, modus: "on", eintraege: [] });
  });
});

describe("exportedNames", () => {
  it("erfasst benannte Deklarationen, Alias-Exporte und Default", () => {
    const menge = exportedNames(
      "src/shared.ts",
      [
        "export function filterOptions() {}",
        "export async function* strom() {}",
        "export const GROESSE = 1;",
        "export let zaehler = 0;",
        "export abstract class Basis {}",
        "export type Option = { a: number };",
        "export interface Props {}",
        "export const enum Modus { A }",
        "export declare function extern(): void;",
        "const b = 1;",
        "export { b as c, type Option as Alias };",
        "export default filterOptions;",
      ].join("\n"),
    );

    expect(menge && [...menge].sort()).toEqual([
      "Alias",
      "Basis",
      "GROESSE",
      "Modus",
      "Option",
      "Props",
      "c",
      "default",
      "extern",
      "filterOptions",
      "strom",
      "zaehler",
    ]);
  });

  it("erfasst destrukturierte Exporte und `as default`", () => {
    const menge = exportedNames(
      "src/shared.ts",
      "export const { a, b: umbenannt, ...rest } = quelle;\n" +
        "export const [erst, zweit] = liste;\n" +
        "const intern = 1;\nexport { intern as default };\n",
    );

    expect(menge && [...menge].sort()).toEqual([
      "a",
      "default",
      "erst",
      "rest",
      "umbenannt",
      "zweit",
    ]);
  });

  it("behandelt SFCs als Default-Export", () => {
    expect(exportedNames("src/SelectSingle.vue", "<template><div /></template>\n")).toEqual(
      new Set(["default"]),
    );
    expect(exportedNames("src/Widget.svelte", "<div />\n")).toEqual(new Set(["default"]));
  });

  it("gibt bei Re-Exporten und CommonJS die unbekannte Menge zurück", () => {
    expect(exportedNames("src/a.ts", 'export * from "./y";\n')).toBeNull();
    expect(exportedNames("src/b.ts", 'export { x } from "./y";\n')).toBeNull();
    expect(exportedNames("src/c.js", "module.exports = { x: 1 };\n")).toBeNull();
    expect(exportedNames("src/d.js", "exports.x = 1;\n")).toBeNull();
  });

  it("ignoriert Exporte in Kommentaren", () => {
    const menge = exportedNames(
      "src/shared.ts",
      "// export const alt = 1;\n/* export function weg() {} */\nexport const neu = 2;\n",
    );

    expect(menge && [...menge]).toEqual(["neu"]);
  });
});

describe("scanClosureImports mit missing-exports", () => {
  it("markiert importierte Namen, die die Zieldatei nicht exportiert", () => {
    const root = baum({
      "src/shared.ts": "export const filterOptions = 1;\n",
      "src/SelectSingle.vue":
        '<template><div /></template>\n<script lang="ts">\n' +
        'import { ensureElementInViewport, filterOptions } from "./shared";\n' +
        "</script>\n",
    });

    const { modus, eintraege } = scan(root, ["src/shared.ts"], [], ".", "missing-exports");

    expect(modus).toBe("missing-exports");
    expect(eintraege).toEqual([
      {
        file: "src/SelectSingle.vue",
        target: "src/shared.ts",
        names: ["ensureElementInViewport", "filterOptions"],
        reexport: false,
        missing: ["ensureElementInViewport"],
      },
    ]);
  });

  it("markiert nichts bei Namespace-Import oder unbekannter Exportmenge", () => {
    const root = baum({
      "src/shared.ts": 'export * from "./intern";\n',
      "src/intern.ts": "export const a = 1;\n",
      "src/ziel.vue": "<template><div /></template>\n",
      "src/namespace.ts": 'import * as alles from "./ziel.vue";\n',
      "src/unbekannt.ts": 'import { irgendwas } from "./shared";\n',
    });

    const { eintraege } = scan(root, ["src/shared.ts", "src/ziel.vue"], [], ".", "missing-exports");

    expect(eintraege.map((entry) => [entry.file, entry.missing])).toEqual([
      ["src/namespace.ts", []],
      ["src/unbekannt.ts", []],
    ]);
  });

  it("liest die Zieldatei über den Präfix aus dem Arbeitsbaum", () => {
    const root = baum({
      "src/shared.ts": "export const a = 1;\n",
      "src/nutzer.ts": 'import { a, b } from "./shared";\n',
    });

    const { eintraege } = scan(
      root,
      ["packages/app/src/shared.ts"],
      [],
      "packages/app",
      "missing-exports",
    );

    expect(eintraege[0].missing).toEqual(["b"]);
  });

  it("lässt bei `on` das Feld weg", () => {
    const root = baum({
      "src/shared.ts": "export const a = 1;\n",
      "src/nutzer.ts": 'import { b } from "./shared";\n',
    });

    expect(scan(root, ["src/shared.ts"]).eintraege[0]).toEqual({
      file: "src/nutzer.ts",
      target: "src/shared.ts",
      names: ["b"],
      reexport: false,
    });
  });
});

describe("renderClosureImportsBlock", () => {
  it("liefert für einen leeren Befund den leeren String", () => {
    expect(renderClosureImportsBlock([])).toBe("");
  });

  it("rendert Importe und Re-Exporte und endet mit einer Leerzeile", () => {
    const block = renderClosureImportsBlock([
      {
        file: "src/SelectSingle.vue",
        target: "src/shared.ts",
        names: ["ensureElementInViewport", "filterOptions"],
        reexport: false,
      },
      { file: "src/index.ts", target: "src/SelectMulti.vue", names: ["*"], reexport: true },
    ]);

    expect(block).toBe(
      "Die folgenden Dateien außerhalb der Closure importieren aus Closure-Dateien und werden " +
        "nach der Migration mitgebaut. Diese Importe müssen weiterhin auflösbar bleiben:\n" +
        "- src/SelectSingle.vue importiert { ensureElementInViewport, filterOptions } aus src/shared.ts\n" +
        "- src/index.ts re-exportiert * aus src/SelectMulti.vue\n\n",
    );
  });

  it("hängt bei missing-exports die fehlenden Exporte an und wechselt den Einleitungssatz", () => {
    const eintraege = [
      {
        file: "src/SelectSingle.vue",
        target: "src/shared.ts",
        names: ["ensureElementInViewport", "filterOptions"],
        reexport: false,
        missing: ["ensureElementInViewport"],
      },
      {
        file: "src/index.ts",
        target: "src/SelectMulti.vue",
        names: ["*"],
        reexport: true,
        missing: [],
      },
    ];

    expect(renderClosureImportsBlock(eintraege, "missing-exports")).toBe(
      "Die folgenden Dateien außerhalb der Closure importieren aus Closure-Dateien und werden " +
        "nach der Migration mitgebaut. Diese Importe müssen auflösbar sein; Namen, die die " +
        "Closure-Datei derzeit nicht exportiert, sind im Zuge der Migration dort anzulegen:\n" +
        "- src/SelectSingle.vue importiert { ensureElementInViewport, filterOptions } aus " +
        "src/shared.ts — davon exportiert src/shared.ts derzeit nicht: ensureElementInViewport\n" +
        "- src/index.ts re-exportiert * aus src/SelectMulti.vue\n\n",
    );
    expect(renderClosureImportsBlock(eintraege)).toBe(renderClosureImportsBlock(eintraege, "on"));
    expect(renderClosureImportsBlock(eintraege, "on")).not.toContain("derzeit nicht");
  });

  it("deckelt die Zeilenzahl und weist den Rest aus", () => {
    const eintraege = Array.from({ length: CLOSURE_IMPORTS_LINE_CAP + 3 }, (_, index) => ({
      file: `src/n${index}.ts`,
      target: "src/shared.ts",
      names: ["a"],
      reexport: false,
    }));

    const zeilen = renderClosureImportsBlock(eintraege).trimEnd().split("\n");

    expect(zeilen).toHaveLength(CLOSURE_IMPORTS_LINE_CAP + 2);
    expect(zeilen.at(-1)).toBe("… und 3 weitere");
  });
});
