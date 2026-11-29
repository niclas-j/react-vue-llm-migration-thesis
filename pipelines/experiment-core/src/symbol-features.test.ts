import { describe, expect, it } from "vitest";
import { extractSymbolFeatures, semanticLoc, symbolFeaturesSha256 } from "./symbol-features.js";

describe("Symbol-Features", () => {
  it("berechnet deterministische Pre-Run-Kovariaten", () => {
    const features = extractSymbolFeatures({
      entryContent: "export function f(x: boolean) {\n if (x) return 1;\n return 0;\n}\n",
      sourceFiles: [{ path: "src/f.ts", content: "export const f = true;\n" }],
      testFiles: [
        { path: "src/f.test.ts", content: "test('f', () => expect(true).toBe(true));\n" },
      ],
      closureDepth: 2,
      thirdPartyDependencies: ["zod"],
    });
    expect(features.locBundle).toBe(1);
    expect(features.numTests).toBe(1);
    expect(features.numAssertions).toBe(1);
    expect(features.cyclomaticApprox).toBe(2);
    expect(symbolFeaturesSha256(features)).toHaveLength(64);
    expect(semanticLoc("// Kommentar\nconst x = 1;\n")).toBe(1);
  });
});
