import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { codeSha256 } from "../../experiment-core/src/test-synthesis.js";
import { loadBundle } from "./bundle.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("Testherkunft im Bündel", () => {
  it("hält versteckte Synth-Tests aus O3 heraus, zählt und portiert sie aber weiterhin", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-synthesis-"));
    roots.push(root);
    fs.mkdirSync(path.join(root, "closure", "src"), { recursive: true });
    fs.mkdirSync(path.join(root, "tests", "src"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "meta.json"),
      JSON.stringify({
        sourceFramework: "react",
        targetFramework: "vue",
        stufe: "S2",
        aliases: [],
      }),
    );
    fs.writeFileSync(
      path.join(root, "entry.json"),
      JSON.stringify({ file: "src/Toggle.tsx", symbol: "Toggle" }),
    );
    fs.writeFileSync(
      path.join(root, "closure", "src", "Toggle.tsx"),
      "export const Toggle = () => null;\n",
    );
    const original = 'test("original", () => expect(1).toBe(1));\n';
    const synthesized = 'test("synthetisch", () => expect(2).toBe(2));\n';
    fs.writeFileSync(path.join(root, "tests", "src", "Toggle.test.tsx"), original);
    fs.writeFileSync(path.join(root, "tests", "src", "Toggle.ma-synth-001.test.tsx"), synthesized);
    fs.writeFileSync(
      path.join(root, "test-contract.json"),
      JSON.stringify({
        schemaVersion: "test-contract-v1",
        visibility: "hidden",
        records: [
          {
            testId: "og:source",
            lineageId: "og",
            benchmarkId: "case",
            origin: "original",
            side: "source",
            transformation: "none",
            parentTestId: null,
            focalSymbolId: "Toggle",
            artifact: "tests/src/Toggle.test.tsx",
            testSha256: codeSha256(original),
            visibilityToMigration: "visible",
          },
          {
            testId: "syn:source",
            lineageId: "syn",
            benchmarkId: "case",
            origin: "synthesized",
            side: "source",
            transformation: "none",
            parentTestId: null,
            focalSymbolId: "Toggle",
            artifact: "tests/src/Toggle.ma-synth-001.test.tsx",
            testSha256: codeSha256(synthesized),
            visibilityToMigration: "hidden",
          },
        ],
      }),
    );

    const bundle = loadBundle(root);
    expect(bundle.sourceTestCode).toContain("original");
    expect(bundle.sourceTestCode).not.toContain("synthetisch");
    expect(bundle.srcNumTests).toBe(2);
    expect(bundle.testOrigin("src/Toggle.test.tsx")).toBe("original");
    expect(bundle.testOrigin("src/Toggle.ma-synth-001.test.tsx")).toBe("synthesized");
  });
});
