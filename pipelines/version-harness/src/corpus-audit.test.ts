import { expect, test } from "bun:test";
import {
  auditCorpusDocument,
  previewCorpusDraw,
  type CorpusAuditDocument,
} from "./corpus-audit.js";
import {
  extractSymbolFeatures,
  symbolFeaturesSha256,
  type SymbolFeatures,
} from "../../experiment-core/src/symbol-features.js";

function features(sourceFiles: number, locBundle: number): SymbolFeatures {
  const base = extractSymbolFeatures({
    entryContent: "export const value = 1;",
    sourceFiles: [{ path: "src/value.ts", content: "export const value = 1;" }],
    testFiles: [],
    closureDepth: 1,
  });
  return {
    ...base,
    sourceFiles,
    locBundle,
  };
}

function task(
  repo: string,
  symbolId: string,
  sourceFiles: number,
  locBundle: number,
): Record<string, unknown> {
  const feature = features(sourceFiles, locBundle);
  return {
    repo,
    symbolId,
    languageClass: "ts",
    features: feature,
    featureSha256: symbolFeaturesSha256(feature),
    eligibility: { status: "eligible" },
  };
}

function document(symbols: unknown[]): CorpusAuditDocument {
  return {
    schemaVersion: "version-corpus-v4",
    aggregateSha256: "aggregate-sha",
    sampling: { seed: "fixture-seed", target: symbols.length },
    symbols,
  };
}

test("Korpus-Audit zählt Feature-Hashes, Reserven und Size-Gate getrennt", () => {
  const report = auditCorpusDocument(
    document([
      task("org/safe", "S1:safe.ts#safe", 2, 100),
      task("org/large", "S2:large.ts#large", 129, 10_001),
    ]),
    "/tmp/fixture/corpus.json",
  );

  expect(report.status).toBe("ok");
  expect(report.sourceTaskCount).toBe(2);
  expect(report.repositories).toBe(2);
  expect(report.featureHashes).toEqual({ valid: 2, missing: 0, invalid: 0 });
  expect(report.sizeGate).toMatchObject({
    status: "ok",
    sizeSafe: 1,
    oversized: 1,
    excludedBySourceFiles: 1,
    excludedByLocBundle: 1,
  });
});

test("Korpus-Preview reproduziert die Ziehung und markiert nur die Size-Gate-Auswahl", () => {
  const preview = previewCorpusDraw(
    document([
      task("org/safe", "S1:safe.ts#safe", 2, 100),
      task("org/large", "S2:large.ts#large", 129, 10_001),
    ]),
    "/tmp/fixture/corpus.json",
    2,
    "preview-seed",
  );

  expect(preview.selected).toBe(2);
  expect(preview.sizeSafe).toBe(1);
  expect(preview.oversized).toBe(1);
  expect(preview.symbols.filter((symbol) => symbol.sizeSafe)).toHaveLength(1);
});

test("Korpus-Audit blockiert fehlende oder falsche Feature-Provenienz", () => {
  const invalid = task("org/bad", "S1:bad.ts#bad", 2, 100);
  invalid.featureSha256 = "wrong";
  const report = auditCorpusDocument(document([invalid]), "/tmp/fixture/corpus.json");

  expect(report.status).toBe("blocked");
  expect(report.featureHashes).toEqual({ valid: 0, missing: 0, invalid: 1 });
  expect(report.sizeGate.status).toBe("blocked");
});
