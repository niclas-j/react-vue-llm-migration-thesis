/**
 * Vorprüfung ohne Modell: je Task nur Arbeitskopie und Baseline-Lauf der Originaltests. Zeigt vor
 * einem Syntheselauf, welche Tasks schon an der Quellseite scheitern würden.
 */
import type { FrameworkSynthTask } from "./framework-dataset.js";
import { baselineRedReason, isGreenBaseline, type SourceRunResult } from "./synthesize.js";

export const BASELINE_ONLY_SCHEMA = "framework-synthesis-baseline-only-v1" as const;

export type BaselineErrorKind = "workspace-error" | "source-baseline-red";

export interface BaselineWorkspaceInfo {
  runner: string;
  installMs: number;
  nodeMajor: number | null;
  nodeFallbackFrom?: number;
  installNodeMajor?: number;
  submodules?: string[];
  restoredLockfile: string[];
  missingLockfile: string[];
}

export interface BaselineOnlyEntry {
  sealId: string;
  repo: string;
  ok: boolean;
  numTests: number;
  numPassed: number;
  numFailed: number;
  errorKind: BaselineErrorKind | null;
  /** Erste Zeile des Grunds; `reason` trägt den vollen Text samt Runner-Ausgabe. */
  shortReason: string | null;
  reason: string | null;
  runner: string | null;
  launcher: string | null;
  sourceRunFlags: string[];
  sourceRunEnv: string[];
  /** Vitest-Projekte im Browser-Mode, mit denen die Baseline lief. */
  browserProjects: string[];
  nodeMajor: number | null;
  /** Node-Major der Qualifikation, wenn die Baseline auf die des Repositories ausgewichen ist. */
  nodeFallbackFrom: number | null;
  /** Node-Major der Installation, wenn sie unter der der Qualifikation gescheitert ist. */
  installNodeMajor: number | null;
  submodules: string[];
  failedTitles: string[];
  restoredLockfile: string[];
  missingLockfile: string[];
  installMs: number | null;
  baselineMs: number | null;
}

function blankEntry(task: Pick<FrameworkSynthTask, "sealId" | "repo">): BaselineOnlyEntry {
  return {
    sealId: task.sealId,
    repo: task.repo,
    ok: false,
    numTests: 0,
    numPassed: 0,
    numFailed: 0,
    errorKind: null,
    shortReason: null,
    reason: null,
    runner: null,
    launcher: null,
    sourceRunFlags: [],
    sourceRunEnv: [],
    browserProjects: [],
    nodeMajor: null,
    nodeFallbackFrom: null,
    installNodeMajor: null,
    submodules: [],
    failedTitles: [],
    restoredLockfile: [],
    missingLockfile: [],
    installMs: null,
    baselineMs: null,
  };
}

export function workspaceErrorEntry(
  task: Pick<FrameworkSynthTask, "sealId" | "repo">,
  reason: string,
): BaselineOnlyEntry {
  return {
    ...blankEntry(task),
    errorKind: "workspace-error",
    shortReason: reason.split("\n")[0],
    reason,
  };
}

/** Dasselbe Urteil wie im Syntheselauf: grün nur mit mindestens einem Test und ohne Fehlschlag. */
export function baselineEntry(
  task: Pick<FrameworkSynthTask, "sealId" | "repo">,
  workspace: BaselineWorkspaceInfo,
  baseline: SourceRunResult,
  baselineMs: number,
): BaselineOnlyEntry {
  const ok = isGreenBaseline(baseline);
  const reason = ok ? null : baselineRedReason(baseline);
  return {
    ...blankEntry(task),
    ok,
    numTests: baseline.numTests,
    numPassed: baseline.numPassed,
    numFailed: baseline.numFailed,
    errorKind: ok ? null : "source-baseline-red",
    shortReason: reason ? reason.split("\n")[0] : null,
    reason,
    runner: workspace.runner,
    launcher: baseline.launcher ?? null,
    sourceRunFlags: baseline.scriptFlags ?? [],
    browserProjects: baseline.browserProjects ?? [],
    sourceRunEnv: baseline.scriptEnv ?? [],
    nodeMajor: baseline.nodeFallback?.to ?? workspace.nodeMajor,
    nodeFallbackFrom: baseline.nodeFallback?.from ?? workspace.nodeFallbackFrom ?? null,
    installNodeMajor: workspace.installNodeMajor ?? null,
    submodules: workspace.submodules ?? [],
    failedTitles: baseline.failedTitles.filter(Boolean),
    restoredLockfile: workspace.restoredLockfile,
    missingLockfile: workspace.missingLockfile,
    installMs: workspace.installMs,
    baselineMs,
  };
}

/** Eine Zeile je Task für stdout, tabulatorgetrennt. */
export function formatBaselineLine(entry: BaselineOnlyEntry): string {
  return [
    entry.sealId,
    entry.ok ? "ok" : "FEHLER",
    `${entry.numPassed}/${entry.numTests}`,
    entry.errorKind ?? "-",
    entry.shortReason ?? "-",
  ].join("\t");
}

export interface BaselineOnlySummary {
  schemaVersion: typeof BASELINE_ONLY_SCHEMA;
  dataset: string;
  generatedAt: string;
  tasks: number;
  counts: { ok: number; "workspace-error": number; "source-baseline-red": number };
  wallMs: number | null;
  concurrency: number | null;
  aborted: string | null;
  entries: BaselineOnlyEntry[];
}

export function buildBaselineOnlySummary(options: {
  dataset: string;
  generatedAt: string;
  entries: BaselineOnlyEntry[];
  aborted: string | null;
  wallMs?: number | null;
  concurrency?: number | null;
}): BaselineOnlySummary {
  const count = (kind: BaselineErrorKind) =>
    options.entries.filter((entry) => entry.errorKind === kind).length;
  return {
    schemaVersion: BASELINE_ONLY_SCHEMA,
    dataset: options.dataset,
    generatedAt: options.generatedAt,
    tasks: options.entries.length,
    counts: {
      ok: options.entries.filter((entry) => entry.ok).length,
      "workspace-error": count("workspace-error"),
      "source-baseline-red": count("source-baseline-red"),
    },
    wallMs: options.wallMs ?? null,
    concurrency: options.concurrency ?? null,
    aborted: options.aborted,
    entries: options.entries,
  };
}
