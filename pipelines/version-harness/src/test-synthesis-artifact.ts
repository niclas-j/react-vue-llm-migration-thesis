import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { repoSlug } from "./config.js";
import {
  codeSha256,
  TEST_SYNTHESIS_MANIFEST_SCHEMA,
  type TestSynthesisManifest,
} from "../../experiment-core/src/test-synthesis.js";

function symbolSlug(symbolId: string): string {
  const readable = symbolId.replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 72);
  const digest = createHash("sha256").update(symbolId).digest("hex").slice(0, 12);
  return `${readable}__${digest}`;
}

export function versionTestSynthesisDir(dataRoot: string, repo: string, symbolId: string): string {
  return path.join(dataRoot, "test-synthesis", repoSlug(repo), symbolSlug(symbolId));
}

export function versionTestSynthesisManifestPath(
  dataRoot: string,
  repo: string,
  symbolId: string,
): string {
  return path.join(versionTestSynthesisDir(dataRoot, repo, symbolId), "manifest.json");
}

export function readVersionTestSynthesisManifest(options: {
  file: string;
  expectedRepo?: string;
  expectedSymbolId: string;
  expectedSha256?: string;
}): TestSynthesisManifest {
  if (!fs.existsSync(options.file)) {
    throw new Error(`Test-Synthese-Manifest fehlt: ${options.file}`);
  }
  const bytes = fs.readFileSync(options.file);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (options.expectedSha256 && digest !== options.expectedSha256) {
    throw new Error(`Test-Synthese-Manifest weicht vom Korpus-Freeze ab: ${options.file}`);
  }
  const manifest = JSON.parse(bytes.toString("utf8")) as TestSynthesisManifest & {
    repo?: string;
  };
  if (
    manifest.schemaVersion !== TEST_SYNTHESIS_MANIFEST_SCHEMA ||
    manifest.benchmark !== "version-upgrade" ||
    manifest.focalSymbolId !== options.expectedSymbolId ||
    (options.expectedRepo && manifest.repo !== options.expectedRepo)
  ) {
    throw new Error(`Test-Synthese-Manifest passt nicht zum Versionstask`);
  }
  const root = path.dirname(options.file);
  for (const record of manifest.records) {
    const artifact = path.resolve(root, record.artifact);
    if (artifact !== root && !artifact.startsWith(root + path.sep)) {
      throw new Error(`Synth-Testpfad verlässt das Artefakt: ${record.artifact}`);
    }
    if (
      !fs.existsSync(artifact) ||
      codeSha256(fs.readFileSync(artifact, "utf8")) !== record.testSha256
    ) {
      throw new Error(`Synth-Test fehlt oder Hash weicht ab: ${record.artifact}`);
    }
  }
  return manifest;
}
