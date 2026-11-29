import * as fs from "node:fs";
import * as path from "node:path";
import { hashFile } from "../../experiment-core/src/fs.js";
import { readJsonFile } from "../../experiment-core/src/fs.js";

// Schemalose Gelegenheitslesung: die Struktur wird an den Aufrufstellen geprüft.
const readJson = readJsonFile<any>;

/**
 * Additiver v2-Vertrag. Alte versiegelte Bündel ohne sourceEligibility bleiben unverändert
 * gültig. Sobald das Feld existiert, ist der mitversiegelte, hashgebundene Nachweis Pflicht.
 */
export function verifySealedSourceEligibility(sealedDir: string): boolean {
  const sealedMeta = readJson(path.join(sealedDir, "meta.json"));
  const sourceEligibility = sealedMeta.sourceEligibility;
  if (sourceEligibility === undefined) return false;
  if (
    sourceEligibility?.schemaVersion !== "framework-source-eligibility-v1" ||
    typeof sourceEligibility.artifact !== "string" ||
    typeof sourceEligibility.sha256 !== "string" ||
    typeof sourceEligibility.fingerprintSha256 !== "string"
  ) {
    throw new Error(`sourceEligibility in meta.json ist unvollständig: ${sealedDir}`);
  }
  const eligibilityPath = path.resolve(sealedDir, sourceEligibility.artifact);
  if (eligibilityPath !== sealedDir && !eligibilityPath.startsWith(sealedDir + path.sep)) {
    throw new Error("sourceEligibility-Artefakt verlässt das versiegelte Bündel");
  }
  if (
    !fs.existsSync(eligibilityPath) ||
    !fs.statSync(eligibilityPath).isFile() ||
    hashFile(eligibilityPath) !== sourceEligibility.sha256
  ) {
    throw new Error(`sourceEligibility-Artefakt fehlt oder Hash weicht ab: ${sealedDir}`);
  }
  const eligibility = readJson(eligibilityPath);
  if (
    eligibility.schemaVersion !== "framework-source-eligibility-v1" ||
    eligibility.status !== "eligible" ||
    eligibility.eligibility?.eligible !== true ||
    eligibility.input?.fingerprintSha256 !== sourceEligibility.fingerprintSha256
  ) {
    throw new Error(`sourceEligibility belegt keine passende Eignung: ${sealedDir}`);
  }
  return true;
}
