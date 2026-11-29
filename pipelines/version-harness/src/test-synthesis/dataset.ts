/**
 * Auflösung eines eingefrorenen 20er-Datensatzes auf die Harness-Symbolzeilen.
 *
 * `<datasetId>/corpus.json` (`migration-corpus-v1`) referenziert Symbole über die Registry-ID
 * `<datasetId>:<hash>`. Der Hash ist die auf 24 Zeichen gekürzte Fingerabdruckbildung
 * sha256(repo\0symbolId) — dieselbe Identität, aus der auch die Eligibility-Artefaktnamen
 * gebildet werden. Darüber wird jede Auswahlzeile eindeutig auf den Harness-Korpus abgebildet.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { readJsonFile, sha256Bytes } from "../../../experiment-core/src/fs.js";
import {
  researchCandidatesRoot,
  resultOutboxRoot,
} from "../../../experiment-core/src/data-paths.js";

const DIRECTION_DIRECTORIES: Record<string, string> = {
  "vue@2->vue@3": "vue-2-to-3",
  "react@17->react@18": "react-17-to-18",
};

export function symbolIdentityHash(repo: string, symbolId: string): string {
  return sha256Bytes(`${repo}\0${symbolId}`).slice(0, 24);
}

export function directionDataRoot(direction: string): string {
  const directory = DIRECTION_DIRECTORIES[direction];
  if (!directory) throw new Error(`Unbekannte Migrationsrichtung: ${direction}`);
  return path.join(researchCandidatesRoot(), "version-migrations", directory);
}

export function datasetCorpusPath(datasetId: string): string {
  return path.join(resultOutboxRoot(), "datasets", datasetId, "corpus.json");
}

export interface HarnessCorpusSymbol {
  framework: string;
  repo: string;
  symbolId: string;
  packageRoot?: string;
  afterFiles: string[];
  testFiles: string[];
  /** Read-only after-state files the migration task shows beside the closure. */
  contextFiles?: string[];
  before: { sha: string };
  after: { sha: string };
  eligibility: { status: string; artifactPath: string; artifactSha256: string } | null;
}

export interface DatasetTask {
  datasetId: string;
  registrySymbolId: string;
  direction: string;
  dataRoot: string;
  symbol: HarnessCorpusSymbol;
}

export function loadDatasetTasks(datasetId: string): DatasetTask[] {
  const corpusFile = datasetCorpusPath(datasetId);
  if (!fs.existsSync(corpusFile)) {
    throw new Error(`Datensatz-Korpus fehlt: ${corpusFile}`);
  }
  const dataset = readJsonFile<any>(corpusFile);
  if (dataset.schemaVersion !== "migration-corpus-v1") {
    throw new Error(`Unerwartetes Datensatzschema: ${dataset.schemaVersion}`);
  }
  const byDirection = new Map<string, Map<string, HarnessCorpusSymbol>>();
  const tasks: DatasetTask[] = [];
  for (const selected of dataset.selected ?? []) {
    const direction: string = selected.direction;
    if (!byDirection.has(direction)) {
      const dataRoot = directionDataRoot(direction);
      const harnessCorpus = readJsonFile<any>(path.join(dataRoot, "corpus.json"));
      byDirection.set(
        direction,
        new Map(
          (harnessCorpus.symbols ?? []).map((symbol: HarnessCorpusSymbol) => [
            symbolIdentityHash(symbol.repo, symbol.symbolId),
            symbol,
          ]),
        ),
      );
    }
    const index = byDirection.get(direction)!;
    const hash = String(selected.symbolId).split(":").pop() ?? "";
    const symbol = index.get(hash);
    if (!symbol) {
      throw new Error(
        `Datensatzsymbol ${selected.symbolId} ist im Harness-Korpus der Richtung ${direction} nicht auffindbar`,
      );
    }
    tasks.push({
      datasetId,
      registrySymbolId: selected.symbolId,
      direction,
      dataRoot: directionDataRoot(direction),
      symbol,
    });
  }
  return tasks;
}
