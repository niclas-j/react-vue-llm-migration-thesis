import { existsSync } from "node:fs";
import * as path from "node:path";
import { inventoryFiles, type BundleFile } from "./bundle-contract.js";
import { readJsonFile } from "./fs.js";
import { stableJsonSha256 } from "./matrix.js";

export const DATASET_BUNDLE_SCHEMA = "dataset-bundle-v1" as const;

export interface DatasetBundleSeal {
  sealId: string;
  symbolId: string;
  datasetId: string;
  path: string;
  packageLockSource: "seal" | "plan-generated";
  packageLockSha256: string;
}

export interface DatasetBundleVersionCorpus {
  datasetId: string;
  artifactPath: string;
  artifactSha256: string;
  path: string;
}

export interface DatasetBundleWorkspace {
  repo: string;
  slug: string;
  beforeSha: string;
  afterSha: string;
  packageRoot: string;
  afterPath: string;
  beforePath: string;
}

export interface DatasetBundleManifest {
  schemaVersion: typeof DATASET_BUNDLE_SCHEMA;
  datasetId: string;
  strand: "framework" | "version";
  createdAt: string;
  corpus: {
    corpusPath: string;
    inventoryPath: string;
    registryPath: string;
    corpusSha256: string;
    inventorySha256: string;
    registrySha256: string;
    directions: string[];
    seed: string;
    taskCount: number;
  };
  seals: DatasetBundleSeal[];
  versionCorpora: DatasetBundleVersionCorpus[];
  workspaces: DatasetBundleWorkspace[];
  eligibility: Array<{ sha256: string; path: string }>;
  dependencyInputs: { path: string; evidenceSha256: string };
  files: BundleFile[];
  datasetBundleSha256: string;
}

/** Der Bundle-Hash bindet ausschließlich das sortierte Dateiinventar — nie den Zeitstempel. */
export function datasetBundleSha256(files: readonly BundleFile[]): string {
  return stableJsonSha256({ schemaVersion: DATASET_BUNDLE_SCHEMA, files });
}

/** Prüft ein bestehendes Bundle gegen sein Inventar; wirft bei jeder Abweichung. */
export function verifyDatasetBundle(root: string): DatasetBundleManifest {
  const manifestPath = path.join(root, "manifest.json");
  if (!existsSync(manifestPath)) throw new Error(`Bundle-Manifest fehlt: ${manifestPath}`);
  const manifest = readJsonFile<DatasetBundleManifest>(manifestPath);
  if (manifest.schemaVersion !== DATASET_BUNDLE_SCHEMA) {
    throw new Error(`Unbekanntes Bundle-Schema: ${manifest.schemaVersion}`);
  }
  const actual = inventoryFiles(root, new Set(["manifest.json"]));
  const expected = new Map(manifest.files.map((file) => [file.path, file]));
  for (const file of actual) {
    const bound = expected.get(file.path);
    if (!bound) throw new Error(`Unerwartete Datei im Bundle: ${file.path}`);
    if (bound.sha256 !== file.sha256 || bound.bytes !== file.bytes) {
      throw new Error(`Datei weicht vom Bundle-Inventar ab: ${file.path}`);
    }
    expected.delete(file.path);
  }
  if (expected.size) {
    throw new Error(`Dateien fehlen im Bundle: ${[...expected.keys()].sort().join(", ")}`);
  }
  const bundleSha256 = datasetBundleSha256(manifest.files);
  if (bundleSha256 !== manifest.datasetBundleSha256) {
    throw new Error(`Bundle-Hash weicht ab: ${bundleSha256} != ${manifest.datasetBundleSha256}`);
  }
  return manifest;
}
