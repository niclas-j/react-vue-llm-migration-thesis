import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Fälligkeit und Aufbewahrung der Checkpoints. Bewusst ohne bun:sqlite, damit die Regeln
 * unter vitest prüfbar bleiben; checkpoint.ts verdrahtet sie mit Snapshot und Restic.
 */

export const CHECKPOINT_DUE_MARKER = ".checkpoint-due.json";
const CHECKPOINT_DIRECTORY = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-\d+$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface CheckpointReportSummary {
  createdAt: string;
  completedAt: string | null;
  remote: { status: string };
}

export interface CheckpointEntry {
  id: string;
  directory: string;
  report: CheckpointReportSummary | null;
}

export interface CheckpointDueMarker {
  schemaVersion: "result-store-checkpoint-due-v1";
  lastChangeAt: string;
  command: string;
}

export interface CheckpointDue {
  due: boolean;
  reason: string;
}

export interface RetentionDecision {
  entry: CheckpointEntry;
  reasons: string[];
}

export interface RetentionPlan {
  keep: RetentionDecision[];
  remove: RetentionDecision[];
}

export interface RetentionPolicy {
  keepNewest: number;
  dailyDays: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = { keepNewest: 5, dailyDays: 30 };

function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function acquireCheckpointLock(checkpointsRoot: string): {
  file: string;
  descriptor: number;
} {
  fs.mkdirSync(checkpointsRoot, { recursive: true });
  const file = path.join(checkpointsRoot, ".checkpoint.lock");
  try {
    const descriptor = fs.openSync(file, "wx", 0o600);
    fs.writeFileSync(descriptor, `${process.pid}\n`);
    return { file, descriptor };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`Ein anderer oder abgebrochener Checkpoint hält die Sperre: ${file}`);
    }
    throw error;
  }
}

export function releaseCheckpointLock(lock: { file: string; descriptor: number }): void {
  fs.closeSync(lock.descriptor);
  fs.rmSync(lock.file, { force: true });
}

/** Vermerkt eine Änderung am Store; der nächste `checkpoint --if-due` sichert sie. */
export function markCheckpointDue(
  checkpointsRoot: string,
  command: string,
  now = new Date(),
): void {
  const marker: CheckpointDueMarker = {
    schemaVersion: "result-store-checkpoint-due-v1",
    lastChangeAt: now.toISOString(),
    command,
  };
  writeAtomic(path.join(checkpointsRoot, CHECKPOINT_DUE_MARKER), `${JSON.stringify(marker)}\n`);
}

export function readCheckpointDueMarker(checkpointsRoot: string): CheckpointDueMarker | null {
  const file = path.join(checkpointsRoot, CHECKPOINT_DUE_MARKER);
  if (!fs.existsSync(file)) return null;
  const marker = JSON.parse(fs.readFileSync(file, "utf8")) as CheckpointDueMarker;
  if (Number.isNaN(Date.parse(marker.lastChangeAt))) {
    throw new Error(`Fälligkeitsmarke ohne gültigen Zeitstempel: ${file}`);
  }
  return marker;
}

function readReport(directory: string): CheckpointReportSummary | null {
  try {
    const report = JSON.parse(
      fs.readFileSync(path.join(directory, "checkpoint.json"), "utf8"),
    ) as CheckpointReportSummary;
    if (Number.isNaN(Date.parse(report.createdAt)) || typeof report.remote?.status !== "string") {
      return null;
    }
    return report;
  } catch {
    return null;
  }
}

/** Nur fertig umbenannte Checkpoint-Verzeichnisse; `.tmp`, `manual/` u. ä. bleiben unberührt. */
export function listCheckpoints(checkpointsRoot: string): CheckpointEntry[] {
  if (!fs.existsSync(checkpointsRoot)) return [];
  return fs
    .readdirSync(checkpointsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && CHECKPOINT_DIRECTORY.test(entry.name))
    .map((entry) => {
      const directory = path.join(checkpointsRoot, entry.name);
      return { id: entry.name, directory, report: readReport(directory) };
    });
}

function createdAtMs(entry: CheckpointEntry): number {
  return entry.report ? Date.parse(entry.report.createdAt) : Number.NEGATIVE_INFINITY;
}

function remoteVerified(entry: CheckpointEntry): boolean {
  return Boolean(entry.report?.completedAt) && entry.report?.remote.status === "verified";
}

/**
 * Fällig ist ein Checkpoint, wenn seit Beginn des letzten erfolgreichen Checkpoints ingestiert
 * wurde. Maßstab ist der Start, nicht das Ende: eine Ingestion während eines laufenden
 * Checkpoints ist in dessen Snapshot nicht sicher enthalten.
 */
export function checkpointDue(
  checkpointsRoot: string,
  options: { localOnly?: boolean } = {},
): CheckpointDue {
  const reference = listCheckpoints(checkpointsRoot)
    .filter(
      (entry) =>
        remoteVerified(entry) ||
        (options.localOnly &&
          Boolean(entry.report?.completedAt) &&
          entry.report?.remote.status === "skipped"),
    )
    .sort((left, right) => createdAtMs(right) - createdAtMs(left))[0];
  if (!reference?.report) {
    return { due: true, reason: "kein abgeschlossener Checkpoint vorhanden" };
  }
  const marker = readCheckpointDueMarker(checkpointsRoot);
  if (!marker) {
    return { due: false, reason: `keine Ingestion vermerkt; letzter Checkpoint ${reference.id}` };
  }
  if (Date.parse(marker.lastChangeAt) >= Date.parse(reference.report.createdAt)) {
    return {
      due: true,
      reason: `${marker.command} um ${marker.lastChangeAt} nach Checkpoint ${reference.id}`,
    };
  }
  return {
    due: false,
    reason: `letzte Änderung ${marker.lastChangeAt} ist in Checkpoint ${reference.id} enthalten`,
  };
}

function localDay(ms: number): string {
  const date = new Date(ms);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

/**
 * Lokal bleiben die neuesten `keepNewest`, je Kalendertag (Ortszeit) der neueste innerhalb der
 * letzten `dailyDays` Tage und der neueste remote verifizierte Checkpoint. Gelöscht wird nur, was
 * nachweislich remote verifiziert ist; Checkpoints ohne lesbaren Report bleiben stehen.
 */
export function planRetention(
  entries: CheckpointEntry[],
  now: Date,
  policy: RetentionPolicy = DEFAULT_RETENTION,
): RetentionPlan {
  const sorted = [...entries].sort((left, right) => createdAtMs(right) - createdAtMs(left));
  const reasons = new Map<string, string[]>(sorted.map((entry) => [entry.id, []]));
  const seenDays = new Set<string>();
  let newestVerifiedSeen = false;
  sorted.forEach((entry, index) => {
    const own = reasons.get(entry.id)!;
    if (!entry.report) {
      own.push("ohne lesbaren Report");
      return;
    }
    const created = createdAtMs(entry);
    if (index < policy.keepNewest) own.push(`unter den neuesten ${policy.keepNewest}`);
    if (now.getTime() - created <= policy.dailyDays * DAY_MS) {
      const day = localDay(created);
      if (!seenDays.has(day)) {
        seenDays.add(day);
        own.push(`neuester am ${day}`);
      }
    }
    if (!newestVerifiedSeen && remoteVerified(entry)) {
      newestVerifiedSeen = true;
      own.push("neuester remote verifizierter");
    }
    if (!own.length && !remoteVerified(entry)) {
      own.push(`Remote-Status ${entry.report.remote.status}, kein verifizierter Upload`);
    }
  });
  const plan: RetentionPlan = { keep: [], remove: [] };
  for (const entry of sorted) {
    const own = reasons.get(entry.id)!;
    if (own.length) plan.keep.push({ entry, reasons: own });
    else
      plan.remove.push({
        entry,
        reasons: ["älter als die Aufbewahrungsregel, remote verifiziert"],
      });
  }
  return plan;
}

export function directoryBytes(directory: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) total += directoryBytes(file);
    else if (entry.isFile()) total += fs.statSync(file).size;
  }
  return total;
}

export interface PruneResult {
  plan: RetentionPlan;
  removedBytes: number;
  dryRun: boolean;
}

/** Erwartet, dass der Aufrufer die Checkpoint-Sperre hält. */
export function pruneCheckpointsLocked(
  checkpointsRoot: string,
  options: { dryRun: boolean; now?: Date; policy?: RetentionPolicy },
): PruneResult {
  const plan = planRetention(
    listCheckpoints(checkpointsRoot),
    options.now ?? new Date(),
    options.policy ?? DEFAULT_RETENTION,
  );
  let removedBytes = 0;
  for (const { entry } of plan.remove) {
    removedBytes += directoryBytes(entry.directory);
    if (!options.dryRun) fs.rmSync(entry.directory, { recursive: true, force: true });
  }
  return { plan, removedBytes, dryRun: options.dryRun };
}

export function pruneCheckpoints(
  checkpointsRoot: string,
  options: { dryRun: boolean; now?: Date; policy?: RetentionPolicy },
): PruneResult {
  const lock = acquireCheckpointLock(checkpointsRoot);
  try {
    return pruneCheckpointsLocked(checkpointsRoot, options);
  } finally {
    releaseCheckpointLock(lock);
  }
}

export function formatPruneResult(result: PruneResult): string {
  const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  const lines = [
    ...result.plan.keep.map(
      ({ entry, reasons }) => `behalten  ${entry.id}  (${reasons.join("; ")})`,
    ),
    ...result.plan.remove.map(
      ({ entry }) => `${result.dryRun ? "löschbar" : "gelöscht"}  ${entry.id}`,
    ),
    `${result.dryRun ? "Dry-Run: " : ""}${result.plan.keep.length} behalten, ` +
      `${result.plan.remove.length} ${result.dryRun ? "würden gelöscht" : "gelöscht"} ` +
      `(${gib(result.removedBytes)}); Restic-Snapshots bleiben unberührt.`,
  ];
  return lines.join("\n");
}
