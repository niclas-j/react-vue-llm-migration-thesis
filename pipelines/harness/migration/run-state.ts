import * as fs from "node:fs";
import * as path from "node:path";
import { finalizedRunDisposition } from "../../experiment-core/src/run-lifecycle.js";

export type RunResumeStatus = "pending" | "completed" | "crashed";

const COMPLETED_C5_CLASSES = new Set([
  "gruen",
  "ausfuehrungsfehler-terminal (Budget B erschoepft)",
  "assertion-fail (portierungs-/genuin-induziert — Offline-Triage manuell)",
  "integritaets-/freeze-verletzt",
  "provider-terminal",
]);

export function classifyRunResult(value: unknown): RunResumeStatus {
  const disposition = finalizedRunDisposition(value);
  if (disposition) return disposition === "complete" ? "completed" : "crashed";
  // Legacy-Kompatibilität für bereits erzeugte run-v1-Artefakte.
  if (!value || typeof value !== "object") return "crashed";
  const c5 = (value as { c5?: unknown }).c5;
  if (!c5 || typeof c5 !== "object") return "crashed";
  const klasse = (c5 as { klasse?: unknown }).klasse;
  if (typeof klasse !== "string" || !klasse.trim()) return "crashed";
  return COMPLETED_C5_CLASSES.has(klasse) ? "completed" : "crashed";
}

export function runResumeStatus(runDir: string): RunResumeStatus {
  const resultFile = path.join(runDir, "run-result.json");
  if (!fs.existsSync(resultFile)) return "pending";
  try {
    return classifyRunResult(JSON.parse(fs.readFileSync(resultFile, "utf8")));
  } catch {
    return "crashed";
  }
}
