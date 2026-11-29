import { describe, expect, it } from "vitest";
import { parseFiles, stripFences } from "./io.js";

describe("stripFences", () => {
  it("nimmt einen wohlgeformten Block unverändert", () => {
    expect(stripFences("```ts\nconst a = 1;\n```\n")).toBe("const a = 1;");
  });

  it("lässt Fences in Doku-Kommentaren im Dateiinhalt stehen", () => {
    const datei =
      "/**\n * @example\n * ```ts\n * const { title } = useTitle('x');\n * ```\n */\nexport const a = 1;";
    expect(stripFences("```ts\n" + datei + "\n```\n")).toBe(datei);
  });

  it("entfernt verwaiste Rand-Fences", () => {
    expect(stripFences("```ts\nconst a = 1;\n")).toBe("const a = 1;");
    expect(stripFences("const a = 1;\n```\n")).toBe("const a = 1;");
    expect(stripFences("const a = 1;\n")).toBe("const a = 1;");
  });

  it("schneidet Prosa nach dem schließenden Fence ab", () => {
    expect(stripFences("```ts\nconst a = 1;\n```\nHinweis dazu.\n")).toBe("const a = 1;");
  });

  it("verliert die Datei nicht, wenn der Fence der nächsten Datei vor deren FILE-Zeile steht", () => {
    expect(stripFences("const a = 1;\n```\n\n```tsx\n")).toBe("const a = 1;");
  });
});

describe("parseFiles", () => {
  it("trennt FILE-Blöcke auch bei Doku-Fences im ersten Block", () => {
    const antwort =
      "// === FILE: lib/a.ts ===\n```ts\n/**\n * ```ts\n * beispiel()\n * ```\n */\nexport const a = 1;\n```\n" +
      "// === FILE: lib/b.ts ===\n```ts\nexport const b = 2;\n```\n";
    const files = parseFiles(antwort);
    expect([...files.keys()]).toEqual(["lib/a.ts", "lib/b.ts"]);
    expect(files.get("lib/a.ts")).toBe(
      "/**\n * ```ts\n * beispiel()\n * ```\n */\nexport const a = 1;\n",
    );
    expect(files.get("lib/b.ts")).toBe("export const b = 2;\n");
  });

  it("verarbeitet Fences vor der FILE-Zeile (Fence umschließt Marker und Inhalt)", () => {
    const antwort =
      "```tsx\n// === FILE: lib/a.ts ===\nexport const a = 1;\n```\n\n```tsx\n// === FILE: lib/b.ts ===\nexport const b = 2;\n```\n";
    const files = parseFiles(antwort);
    expect(files.get("lib/a.ts")).toBe("export const a = 1;\n");
    expect(files.get("lib/b.ts")).toBe("export const b = 2;\n");
  });

  it("liefert bei FILE-Markierung innerhalb des Fence-Blocks den Blockinhalt statt eines leeren Blocks", () => {
    const antwort = [
      "```tsx",
      "// === FILE: src/a.spec.tsx ===",
      "import { it } from 'vitest'",
      "it('x', () => {})",
      "```",
      "",
      "```tsx",
      "// === FILE: src/b.tsx ===",
      "export const b = 1",
      "```",
    ].join("\n");
    const files = parseFiles(antwort);
    expect(files.get("src/a.spec.tsx")).toBe("import { it } from 'vitest'\nit('x', () => {})\n");
    expect(files.get("src/b.tsx")).toBe("export const b = 1\n");
  });

  it("liest die Markierung vor dem Fence unverändert, auch ohne Sprachkennung", () => {
    const antwort =
      "// === FILE: src/a.ts ===\n```ts\nexport const a = 1\n```\n\n// === FILE: src/b.ts ===\n```\nexport const b = 2\n```\n";
    const files = parseFiles(antwort);
    expect(files.get("src/a.ts")).toBe("export const a = 1\n");
    expect(files.get("src/b.ts")).toBe("export const b = 2\n");
  });
});
