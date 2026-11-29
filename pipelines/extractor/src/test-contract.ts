import * as fs from "node:fs";
import * as path from "node:path";
import { codeSha256, type TestArtifactRecord } from "../../experiment-core/src/test-synthesis.js";

/** `og:`-Records des Testvertrags; einzige Quelle des Schemas für Materialisierung und Synthese. */
export function originalTestRecords(
  symbolId: string,
  sourceRoot: string,
  relativeTests: readonly string[],
): TestArtifactRecord[] {
  return relativeTests.map((relative, index) => {
    const ordinal = String(index + 1).padStart(3, "0");
    return {
      testId: `og:${symbolId}:${ordinal}:source`,
      lineageId: `og:${symbolId}:${ordinal}`,
      benchmarkId: symbolId,
      origin: "original",
      side: "source",
      transformation: "none",
      parentTestId: null,
      focalSymbolId: symbolId,
      artifact: `tests/${relative.replaceAll("\\", "/")}`,
      testSha256: codeSha256(fs.readFileSync(path.join(sourceRoot, relative), "utf8")),
      visibilityToMigration: "visible",
    };
  });
}
