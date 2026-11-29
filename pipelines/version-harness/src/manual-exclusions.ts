/**
 * Overlay für dokumentierte manuelle Symbolausschlüsse (Nutzerentscheidung). Es greift nur bei
 * Symbolen, deren Gates deterministisch nicht ausführbar sind, und verändert ausschließlich die
 * abgeleiteten Sichten — die Eligibility-Artefakte auf Platte bleiben unangetastet.
 */
import * as path from "node:path";
import { readJsonFileIfExists } from "../../experiment-core/src/fs.js";

/** V1 enthielt ausschließlich Symbolentscheidungen und bleibt lesbar. */
export const LEGACY_MANUAL_EXCLUSIONS_SCHEMA = "version-manual-exclusions-v1";
export const MANUAL_EXCLUSIONS_SCHEMA = "version-manual-exclusions-v2";
export const MANUALLY_EXCLUDED_STATUS = "manually-excluded";

export interface ManualExclusionEntry {
  repo: string;
  symbolId: string;
  reason: string;
  decidedBy: string;
  decidedAt: string;
}

export type ManualRepositoryExclusionEvidenceKind = "policy" | "validation" | "log" | "other";

/**
 * Eine Repositoryentscheidung muss auf ein konkret referenziertes, gehashtes Artefakt zeigen.
 * Der Hash wird bewusst nicht gegen einen flüchtigen Workspace aufgelöst: Das Overlay verändert
 * keinen Pipelinezustand, sondern dokumentiert die externe, reproduzierbar referenzierbare
 * Terminalentscheidung.
 */
export interface ManualRepositoryExclusionEvidence {
  kind: ManualRepositoryExclusionEvidenceKind;
  sha256: string;
  reference: string;
}

export interface ManualRepositoryExclusionEntry {
  repo: string;
  reason: string;
  decidedBy: string;
  decidedAt: string;
  decisionEvidence: readonly ManualRepositoryExclusionEvidence[];
}

export type ManualExclusionIndex = ReadonlyMap<string, ManualExclusionEntry>;
export type ManualRepositoryExclusionIndex = ReadonlyMap<string, ManualRepositoryExclusionEntry>;

export interface ManualExclusionOverlay {
  symbols: ManualExclusionIndex;
  repositories: ManualRepositoryExclusionIndex;
}

export type ManualExclusionDecision =
  | { effect: "none" }
  | { effect: "ignored"; entry: ManualExclusionEntry }
  | { effect: "excluded"; entry: ManualExclusionEntry };

export type ManualRepositoryExclusionDecision =
  | { effect: "none" }
  | { effect: "ignored"; entry: ManualRepositoryExclusionEntry }
  | { effect: "excluded"; entry: ManualRepositoryExclusionEntry };

export interface ManualExclusionSubject {
  status: string;
  eligibility: { status: string } | null;
}

export function manualExclusionsPath(dataRoot: string): string {
  return path.join(dataRoot, "manual-exclusions.json");
}

function exclusionKey(repo: string, symbolId: string): string {
  return `${repo}\0${symbolId}`;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isoTimestamp(value: unknown): value is string {
  return (
    nonEmptyString(value) &&
    /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isEvidence(value: unknown): value is ManualRepositoryExclusionEvidence {
  const evidence = value as Partial<ManualRepositoryExclusionEvidence> | null;
  return (
    typeof evidence === "object" &&
    evidence !== null &&
    ["policy", "validation", "log", "other"].includes(String(evidence.kind)) &&
    typeof evidence.sha256 === "string" &&
    /^[a-f0-9]{64}$/i.test(evidence.sha256) &&
    nonEmptyString(evidence.reference)
  );
}

function repositoryEntry(value: unknown): ManualRepositoryExclusionEntry | null {
  const entry = value as Partial<ManualRepositoryExclusionEntry> | null;
  if (
    typeof entry !== "object" ||
    entry === null ||
    !nonEmptyString(entry.repo) ||
    !nonEmptyString(entry.reason) ||
    !nonEmptyString(entry.decidedBy) ||
    !isoTimestamp(entry.decidedAt) ||
    !Array.isArray(entry.decisionEvidence) ||
    entry.decisionEvidence.length === 0 ||
    !entry.decisionEvidence.every(isEvidence)
  ) {
    return null;
  }
  return {
    repo: entry.repo,
    reason: entry.reason,
    decidedBy: entry.decidedBy,
    decidedAt: entry.decidedAt,
    decisionEvidence: entry.decisionEvidence,
  };
}

export function readManualExclusions(dataRoot: string): ManualExclusionOverlay {
  const overlayPath = manualExclusionsPath(dataRoot);
  let overlay: any = null;
  try {
    overlay = readJsonFileIfExists<any>(overlayPath);
  } catch {
    console.error(`[manual-exclusions] Overlay unlesbar und ignoriert: ${overlayPath}`);
    return { symbols: new Map(), repositories: new Map() };
  }
  if (!overlay) return { symbols: new Map(), repositories: new Map() };
  const schemaSupported =
    overlay.schemaVersion === LEGACY_MANUAL_EXCLUSIONS_SCHEMA ||
    overlay.schemaVersion === MANUAL_EXCLUSIONS_SCHEMA;
  if (!schemaSupported || !Array.isArray(overlay.entries)) {
    console.error(`[manual-exclusions] Overlay mit unbekanntem Schema ignoriert: ${overlayPath}`);
    return { symbols: new Map(), repositories: new Map() };
  }
  const repositoryEntries = Array.isArray(overlay.repositoryEntries)
    ? overlay.repositoryEntries
    : [];
  if (overlay.repositoryEntries !== undefined && !Array.isArray(overlay.repositoryEntries)) {
    console.error(`[manual-exclusions] Repository-Overlay unlesbar und ignoriert: ${overlayPath}`);
  }
  const symbols = new Map<string, ManualExclusionEntry>();
  for (const entry of overlay.entries) {
    if (typeof entry?.repo !== "string" || typeof entry?.symbolId !== "string") {
      console.error(`[manual-exclusions] Eintrag ohne repo/symbolId ignoriert: ${overlayPath}`);
      continue;
    }
    symbols.set(exclusionKey(entry.repo, entry.symbolId), {
      repo: entry.repo,
      symbolId: entry.symbolId,
      reason: typeof entry.reason === "string" ? entry.reason : "",
      decidedBy: typeof entry.decidedBy === "string" ? entry.decidedBy : "",
      decidedAt: typeof entry.decidedAt === "string" ? entry.decidedAt : "",
    });
  }
  const repositories = new Map<string, ManualRepositoryExclusionEntry>();
  for (const value of repositoryEntries) {
    const entry = repositoryEntry(value);
    if (!entry) {
      console.error(
        `[manual-exclusions] Repositoryeintrag ohne gültige hashgebundene Evidenz ignoriert: ${overlayPath}`,
      );
      continue;
    }
    repositories.set(entry.repo, entry);
  }
  return { symbols, repositories };
}

export function manualExclusionDecision(
  subject: ManualExclusionSubject,
  repo: string,
  symbolId: string,
  exclusions: ManualExclusionOverlay,
): ManualExclusionDecision {
  const entry = exclusions.symbols.get(exclusionKey(repo, symbolId));
  if (!entry) return { effect: "none" };
  if (subject.status === "eligible" || subject.eligibility?.status === "eligible") {
    return { effect: "ignored", entry };
  }
  if (subject.status === "retry" || subject.eligibility?.status === "setup-error") {
    return { effect: "excluded", entry };
  }
  return { effect: "none" };
}

/**
 * Repositoryausschlüsse dürfen ausschließlich einen persistierten Infrastruktur-Timeout
 * terminalisieren. Sie können weder grüne/qualifizierte Zustände noch fachliche oder
 * technische Symbolgates überdecken.
 */
export function manualRepositoryExclusionDecision(
  repositoryStatus: string,
  repo: string,
  exclusions: ManualExclusionOverlay,
): ManualRepositoryExclusionDecision {
  const entry = exclusions.repositories.get(repo);
  if (!entry) return { effect: "none" };
  if (repositoryStatus !== "infrastructure-retry") return { effect: "ignored", entry };
  return { effect: "excluded", entry };
}

export function manualExclusionReason(entry: ManualExclusionEntry): string {
  return `manuell-ausgeschlossen: ${entry.reason}`;
}
