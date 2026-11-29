import { describe, expect, it } from "vitest";
import { UNPARSED_EDITS_INTRO, renderUnparsedEditsBlock } from "./rejected-files.js";

describe("renderUnparsedEditsBlock", () => {
  it("bleibt ohne verworfenen Block leer", () => {
    expect(renderUnparsedEditsBlock([])).toBe("");
  });

  it("nennt je verworfenem Block die Zeile vor dem SEARCH-Marker", () => {
    const block = renderUnparsedEditsBlock(["// EDIT src/a.ts", ""]);
    expect(block.startsWith(UNPARSED_EDITS_INTRO)).toBe(true);
    expect(block).toContain("- Block nach der Zeile: `// EDIT src/a.ts`");
    expect(block).toContain("- Block nach der Zeile: (leer)");
    expect(block).toContain("Die Zieldateien enthalten diese Änderungen nicht");
  });
});
