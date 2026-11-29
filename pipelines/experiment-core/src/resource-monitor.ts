import * as fs from "node:fs";
import { processTableSummary, readProcessTable } from "./process-sweep.js";

export interface CgroupPids {
  current: number | null;
  /** `null` steht für ein unbegrenztes Kontingent (`max`) oder eine unlesbare Quelle. */
  max: number | null;
}

export interface ResourceSnapshot {
  at: string;
  pids: CgroupPids;
  processes: number | null;
  zombies: number | null;
  threads: number | null;
  workFreeBytes: number | null;
  memAvailableBytes: number | null;
}

export interface ResourceSnapshotOptions {
  cgroupRoot?: string;
  procRoot?: string;
  meminfoPath?: string;
}

const DEFAULT_CGROUP_ROOT = "/sys/fs/cgroup";
const DEFAULT_PROC_ROOT = "/proc";

function readNumberFile(file: string): number | null {
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    if (raw === "max" || raw === "") return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export function readCgroupPids(cgroupRoot = DEFAULT_CGROUP_ROOT): CgroupPids {
  return {
    current: readNumberFile(`${cgroupRoot}/pids.current`),
    max: readNumberFile(`${cgroupRoot}/pids.max`),
  };
}

function readMemAvailableBytes(meminfoPath: string): number | null {
  try {
    const kiB = fs.readFileSync(meminfoPath, "utf8").match(/^MemAvailable:\s+(\d+)\s+kB$/m)?.[1];
    return kiB ? Number(kiB) * 1024 : null;
  } catch {
    return null;
  }
}

function readFreeBytes(directory: string): number | null {
  try {
    const stat = fs.statfsSync(directory, { bigint: true });
    return Number(stat.bavail * stat.bsize);
  } catch {
    return null;
  }
}

/** Jede Quelle einzeln fehlertolerant: die Telemetrie darf einen Messlauf niemals abbrechen. */
export function readResourceSnapshot(
  workRoot: string,
  options: ResourceSnapshotOptions = {},
): ResourceSnapshot {
  const table = readProcessTable(options.procRoot ?? DEFAULT_PROC_ROOT);
  const summary = table.length ? processTableSummary(table) : null;
  return {
    at: new Date().toISOString(),
    pids: readCgroupPids(options.cgroupRoot ?? DEFAULT_CGROUP_ROOT),
    processes: summary?.processes ?? null,
    zombies: summary?.zombies ?? null,
    threads: summary?.threads ?? null,
    workFreeBytes: readFreeBytes(workRoot),
    memAvailableBytes: readMemAvailableBytes(options.meminfoPath ?? `${DEFAULT_PROC_ROOT}/meminfo`),
  };
}

function count(value: number | null): string {
  return value === null ? "?" : String(value);
}

function gibibytes(value: number | null): string {
  return value === null ? "?" : `${(value / 1024 ** 3).toFixed(1)} GiB`;
}

export function formatResourceLine(snapshot: ResourceSnapshot): string {
  const share =
    snapshot.pids.current !== null && snapshot.pids.max !== null && snapshot.pids.max > 0
      ? ` (${Math.round((100 * snapshot.pids.current) / snapshot.pids.max)} %)`
      : "";
  return [
    `[res] pids=${count(snapshot.pids.current)}/${count(snapshot.pids.max)}${share}`,
    `procs=${count(snapshot.processes)}`,
    `zombies=${count(snapshot.zombies)}`,
    `threads=${count(snapshot.threads)}`,
    `work-frei=${gibibytes(snapshot.workFreeBytes)}`,
    `mem-frei=${gibibytes(snapshot.memAvailableBytes)}`,
  ].join(" ");
}

/** Anteil des belegten PID-Kontingents; `null`, solange Ist oder Grenze fehlen. */
export function pidBudgetShare(pids: CgroupPids): number | null {
  if (pids.current === null || pids.max === null || pids.max <= 0) return null;
  return pids.current / pids.max;
}
