/**
 * Entscheidung je Task, ob ein Lauf mit `--resume`/`--retry-status` ihn überspringt oder neu
 * rechnet. Allein aus Flags und Manifest: Eltern- und Kindprozess kommen zum selben Plan.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { readJsonFileIfExists } from "../../experiment-core/src/fs.js";
import {
  FRAMEWORK_SYNTHESIS_STATUSES,
  type FrameworkCandidateManifest,
  type FrameworkSynthesisStatus,
  type ReusedCandidate,
} from "./synthesize.js";

/**
 * Ergebnisse, die `--resume` überspringt. `workspace-error` und `generation-failed` fehlen: sie
 * gelten als vorübergehend und werden mit `--resume` neu gerechnet. `source-baseline-red` steht
 * hier, weil derselbe Lauf dieselbe Baseline liefert; nach einer Werkzeugkorrektur holt
 * `--retry-status=source-baseline-red` diese Tasks zurück.
 */
export const RESUME_FINAL: FrameworkSynthesisStatus[] = [
  "passed",
  "collection-failed",
  "flaky-or-red",
  "source-baseline-red",
  "provider-filter",
];

export type TaskPlan =
  | { action: "skip"; previous: FrameworkCandidateManifest }
  | { action: "run"; reuse: ReusedCandidate | null };

/** Gespeicherter Kandidat eines früheren Laufs; ohne ihn wird neu generiert. */
function storedCandidate(
  directory: string,
  previous: FrameworkCandidateManifest,
): ReusedCandidate | null {
  const file = path.join(directory, "raw", "generated-candidate.txt");
  if (!fs.existsSync(file) || !previous.generator) return null;
  return {
    code: fs.readFileSync(file, "utf8"),
    fromStatus: previous.status,
    provenance: previous.generator,
    usage: previous.llmUsage,
    requestedTests: previous.tests.requested,
  };
}

/**
 * Ohne beide Flags wird jeder Task neu gerechnet. `--retry-status` liest die Manifeste wie
 * `--resume` und rechnet zusätzlich Tasks mit einem der genannten Status neu (mit gespeichertem
 * Kandidaten, falls vorhanden); ihr Manifest wird überschrieben, alle anderen abgeschlossenen
 * Ergebnisse bleiben stehen.
 */
export function planTask(
  directory: string,
  options: { resume: boolean; retryStatuses: FrameworkSynthesisStatus[] },
): TaskPlan {
  const consult = options.resume || options.retryStatuses.length > 0;
  const previous = consult
    ? readJsonFileIfExists<FrameworkCandidateManifest>(path.join(directory, "manifest.json"))
    : null;
  if (!previous) return { action: "run", reuse: null };
  if (options.retryStatuses.includes(previous.status)) {
    return { action: "run", reuse: storedCandidate(directory, previous) };
  }
  if (RESUME_FINAL.includes(previous.status)) return { action: "skip", previous };
  return { action: "run", reuse: null };
}

export function parseRetryStatuses(value: string | undefined): FrameworkSynthesisStatus[] {
  const statuses = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const status of statuses) {
    if (!FRAMEWORK_SYNTHESIS_STATUSES.includes(status as FrameworkSynthesisStatus)) {
      throw new Error(`--retry-status: unbekannter Status "${status}"`);
    }
  }
  return statuses as FrameworkSynthesisStatus[];
}
