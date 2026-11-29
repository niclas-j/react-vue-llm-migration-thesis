import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { codeSha256 } from "../../experiment-core/src/test-synthesis.js";
import { loadBundle, portTargets } from "./bundle.js";
import { frozenTestPaths } from "./freeze.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const SPEC = 'it("waypoint", () => expect(1).toBe(1));\n';
const HELPER = "export const setupIntersectionObserver = (): void => {};\n";

function writeBundle(withContract: boolean): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-test-helper-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "closure", "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "tests", "src", "__tests__"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "meta.json"),
    JSON.stringify({
      sourceFramework: "vue",
      targetFramework: "react",
      stufe: "S1",
      aliases: [],
    }),
  );
  fs.writeFileSync(
    path.join(root, "entry.json"),
    JSON.stringify({ file: "src/composable.ts", symbol: "useWaypoint" }),
  );
  fs.writeFileSync(
    path.join(root, "closure", "src", "composable.ts"),
    "export const useWaypoint = () => null;\n",
  );
  fs.writeFileSync(path.join(root, "tests", "src", "__tests__", "composable.spec.ts"), SPEC);
  fs.writeFileSync(path.join(root, "tests", "src", "__tests__", "setup.ts"), HELPER);
  if (withContract) {
    fs.writeFileSync(
      path.join(root, "test-contract.json"),
      JSON.stringify({
        schemaVersion: "test-contract-v1",
        visibility: "visible",
        records: [
          {
            testId: "og:S1:composable#useWaypoint:001:source",
            lineageId: "og:S1:composable#useWaypoint:001",
            benchmarkId: "S1:composable#useWaypoint",
            origin: "original",
            side: "source",
            transformation: "none",
            parentTestId: null,
            focalSymbolId: "S1:composable#useWaypoint",
            artifact: "tests/src/__tests__/composable.spec.ts",
            testSha256: codeSha256(SPEC),
            visibilityToMigration: "visible",
          },
        ],
      }),
    );
  }
  return root;
}

describe("Testhelfer unter tests/ ohne Vertrags-Record", () => {
  it("klassifiziert eine vertragslose Datei unter __tests__/ als Helfer, nicht als Spec", () => {
    const bundle = loadBundle(writeBundle(true));

    expect(bundle.specBundle.map((f) => f.rel)).toEqual(["src/__tests__/composable.spec.ts"]);
    expect(bundle.helperBundle.map((f) => f.rel)).toEqual(["src/__tests__/setup.ts"]);
    expect(bundle.isTestRel("src/__tests__/setup.ts")).toBe(false);
    expect(bundle.isTestRel("src/__tests__/composable.spec.ts")).toBe(true);
    expect(bundle.srcNumTests).toBe(1);
  });

  it("portiert den Helfer mit, verlangt für ihn aber keinen Source-Record", () => {
    const root = writeBundle(true);
    const bundle = loadBundle(root);
    const ports = portTargets(bundle);

    expect(ports.map((p) => p.target).sort()).toEqual([
      "src/__tests__/composable.spec.tsx",
      "src/__tests__/setup.tsx",
    ]);
    // Invariante von appendTargetContractRecords (port-run.ts): jedes Testziel hat einen Record.
    const sourceArtifacts = new Set(
      (bundle.testContract?.records ?? [])
        .filter((record) => record.side === "source")
        .map((record) => record.artifact.replace(/^tests\//, "")),
    );
    const ohneRecord = ports
      .filter((port) => bundle.isTestRel(port.rel))
      .filter((port) => !sourceArtifacts.has(port.rel));
    expect(ohneRecord).toEqual([]);
  });

  it("friert den portierten Helfer weiterhin ein", () => {
    const bundle = loadBundle(writeBundle(true));

    expect(frozenTestPaths(bundle).sort()).toEqual([
      "src/__tests__/composable.spec.tsx",
      "src/__tests__/setup.tsx",
    ]);
  });

  it("behält ohne Testvertrag die reine Pfadklassifikation bei", () => {
    const bundle = loadBundle(writeBundle(false));

    expect(bundle.specBundle.map((f) => f.rel).sort()).toEqual([
      "src/__tests__/composable.spec.ts",
      "src/__tests__/setup.ts",
    ]);
    expect(bundle.helperBundle).toEqual([]);
  });
});
