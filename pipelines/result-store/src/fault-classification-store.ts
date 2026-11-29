import * as fs from "node:fs";
import * as path from "node:path";
import {
  hashFile,
  readJsonFile as readJson,
  writeJsonAtomic,
} from "../../experiment-core/src/index.js";
import {
  buildDeferredDiagnosisRequest,
  categorizeRun,
  type ClassificationArtifactText,
  type DeferredDiagnosisRequest,
  type FaultClassification,
} from "./fault-categorizer";
import { validateFaultClassification } from "./fault-classification-validator";

export interface StoredClassification {
  classification: FaultClassification;
  classificationPath: string;
  diagnosisRequest: DeferredDiagnosisRequest | null;
  diagnosisRequestPath: string | null;
  reused: boolean;
}

function classificationFile(runDir: string, classificationId: string): string {
  return path.join(runDir, "diagnostics", "fault-classifications", `${classificationId}.json`);
}

function requestFile(runDir: string, requestId: string): string {
  return path.join(runDir, "diagnostics", "fault-diagnosis-requests", `${requestId}.json`);
}

function readRunArtifactTexts(
  result: Record<string, any>,
  runDir: string,
): ClassificationArtifactText[] {
  const manifestPath =
    typeof result.artifacts?.manifestPath === "string"
      ? path.resolve(runDir, result.artifacts.manifestPath)
      : path.join(runDir, "artifacts", "manifest.json");
  const artifactRoot = path.dirname(manifestPath);
  const files = Array.isArray(result.artifacts?.files) ? result.artifacts.files : [];
  const texts: ClassificationArtifactText[] = [];
  for (const [index, entry] of files.entries()) {
    if (entry?.category !== "model" && entry?.category !== "source" && entry?.category !== "test")
      continue;
    if (typeof entry.path !== "string" || typeof entry.sourcePath !== "string") continue;
    const absolute = path.resolve(artifactRoot, entry.path);
    if (!absolute.startsWith(`${artifactRoot}${path.sep}`) || !fs.existsSync(absolute)) continue;
    texts.push({
      sourcePath: entry.sourcePath,
      role: entry.category,
      content: fs.readFileSync(absolute, "utf8"),
      sourcePointer: `/artifacts/files/${index}`,
    });
  }
  return texts;
}

export function categorizeRunFile(resultFile: string): StoredClassification {
  const absolute = path.resolve(resultFile);
  if (path.basename(absolute) !== "run-result.json" || !fs.existsSync(absolute)) {
    throw new Error("Klassifikation benötigt eine vorhandene run-result.json.");
  }
  const result = readJson<Record<string, any>>(absolute);
  const inputSha256 = hashFile(absolute);
  const runDir = path.dirname(absolute);
  const generated = validateFaultClassification(
    categorizeRun(result, {
      sourcePath: absolute,
      sha256: inputSha256,
      artifactTexts: readRunArtifactTexts(result, runDir),
    }),
  );
  const output = classificationFile(runDir, generated.classificationId);
  let reused = false;
  let classification = generated;
  if (fs.existsSync(output)) {
    const existing = validateFaultClassification(readJson<FaultClassification>(output));
    if (
      existing.classificationId !== generated.classificationId ||
      existing.input.sha256 !== inputSha256
    ) {
      throw new Error(`Kollidierendes Klassifikationsartefakt: ${output}`);
    }
    classification = existing;
    reused = true;
  } else {
    writeJsonAtomic(output, classification);
  }

  const diagnosisRequest = buildDeferredDiagnosisRequest(result, classification);
  let diagnosisRequestPath: string | null = null;
  if (diagnosisRequest) {
    diagnosisRequestPath = requestFile(runDir, diagnosisRequest.requestId);
    if (fs.existsSync(diagnosisRequestPath)) {
      const existing = readJson<DeferredDiagnosisRequest>(diagnosisRequestPath);
      if (
        existing.requestId !== diagnosisRequest.requestId ||
        existing.classificationId !== classification.classificationId
      ) {
        throw new Error(`Kollidierender Diagnoseauftrag: ${diagnosisRequestPath}`);
      }
    } else {
      writeJsonAtomic(diagnosisRequestPath, diagnosisRequest);
    }
  }
  return {
    classification,
    classificationPath: output,
    diagnosisRequest,
    diagnosisRequestPath,
    reused,
  };
}
