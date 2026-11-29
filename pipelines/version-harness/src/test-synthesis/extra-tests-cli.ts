/**
 * Qualifizierte Synthese-Kandidaten (`status: "passed"`) als Zusatztest-Verzeichnis für
 * `result-store re-exec-export --extra-tests=<dir>` ablegen: `<out>/<taskId>/<executionPath>`.
 *
 * Usage:
 *   npm run test-synthesis-extra-tests -- --synthesis=<outbox>/test-synthesis/<datasetId> --out=<dir>
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { sha256Bytes } from "../../../experiment-core/src/index.js";
import { flag, hasFlag } from "../config.js";
import { taskIdFor } from "./task-id.js";

function main(): void {
  const synthesis = flag("synthesis");
  const out = flag("out");
  if (hasFlag("help") || !synthesis || !out) {
    console.log("Usage: --synthesis=<verzeichnis mit */manifest.json> --out=<zielverzeichnis>");
    if (!hasFlag("help")) process.exitCode = 1;
    return;
  }
  let exported = 0;
  let skipped = 0;
  for (const entry of fs.readdirSync(synthesis, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestFile = path.join(synthesis, entry.name, "manifest.json");
    if (!fs.existsSync(manifestFile)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    if (manifest.status !== "passed") {
      skipped += 1;
      continue;
    }
    const source = path.join(synthesis, entry.name, manifest.candidate.artifact);
    const content = fs.readFileSync(source);
    if (sha256Bytes(content) !== manifest.candidate.sha256) {
      throw new Error(`Kandidat ${source} passt nicht zum Manifest-Hash`);
    }
    const executionPath = String(manifest.candidate.executionPath);
    if (executionPath.startsWith("/") || executionPath.split("/").includes("..")) {
      throw new Error(`Unsicherer Kandidatenpfad: ${executionPath}`);
    }
    const target = path.join(out, taskIdFor(manifest.repo, manifest.symbolId), executionPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    exported += 1;
  }
  console.error(
    `[extra-tests] ${exported} Kandidat(en) exportiert, ${skipped} nicht qualifiziert -> ${out}`,
  );
}

main();
