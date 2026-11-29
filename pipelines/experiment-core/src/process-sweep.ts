import * as fs from "node:fs";
import * as path from "node:path";

export interface ProcessEntry {
  pid: number;
  ppid: number;
  /** Prozesszustand aus /proc/<pid>/stat, z. B. `R`, `S`, `Z`. */
  state: string;
  threads: number;
  cwd: string | null;
  cmdline: string | null;
}

export interface ProcessTableSummary {
  processes: number;
  zombies: number;
  threads: number;
}

export interface ProcessSweepResult {
  killed: number[];
  /** Treffer unter `root`, auch wenn das Signal ins Leere ging. */
  matched: number;
  /** Zombies im gesamten Container, nicht nur unter `root`. */
  zombies: number;
}

/** Läuft ohne spawn/exec über /proc — bei ausgeschöpftem PID-Budget darf der Sweep selbst nicht
 *  forken. Jeder Lesefehler (ENOENT/EACCES/ESRCH) bedeutet nur, dass der Prozess bereits weg oder
 *  fremd ist. */
function readProcessCwd(procRoot: string, pid: number): string | null {
  try {
    return fs.readlinkSync(`${procRoot}/${pid}/cwd`);
  } catch {
    return null;
  }
}

function readProcessCmdline(procRoot: string, pid: number): string | null {
  try {
    return fs.readFileSync(`${procRoot}/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
  } catch {
    return null;
  }
}

/**
 * Zerlegt eine Zeile aus /proc/<pid>/stat. Der Prozessname (Feld 2) steht in Klammern und darf
 * selbst Klammern und Leerzeichen enthalten; deshalb wird erst hinter der letzten `)` gesplittet.
 */
export function parseProcessStat(
  content: string,
): { pid: number; ppid: number; state: string; threads: number } | null {
  const close = content.lastIndexOf(")");
  const firstSpace = content.indexOf(" ");
  if (close < 0 || firstSpace < 0) return null;
  const pid = Number(content.slice(0, firstSpace));
  if (!Number.isInteger(pid)) return null;
  const rest = content
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  // rest[0] ist Feld 3 (state); num_threads ist Feld 20, also rest[17].
  const state = rest[0];
  const ppid = Number(rest[1]);
  const threads = Number(rest[17]);
  if (!state || !Number.isInteger(ppid)) return null;
  return { pid, ppid, state, threads: Number.isInteger(threads) ? threads : 0 };
}

/** Momentaufnahme aller sichtbaren Prozesse. Zombies tragen weder cwd noch cmdline. */
export function readProcessTable(procRoot = "/proc"): ProcessEntry[] {
  if (process.platform !== "linux") return [];
  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return [];
  }
  const table: ProcessEntry[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let stat: string;
    try {
      stat = fs.readFileSync(`${procRoot}/${entry}/stat`, "utf8");
    } catch {
      continue;
    }
    const parsed = parseProcessStat(stat);
    if (!parsed) continue;
    const zombie = parsed.state === "Z";
    table.push({
      ...parsed,
      cwd: zombie ? null : readProcessCwd(procRoot, parsed.pid),
      cmdline: zombie ? null : readProcessCmdline(procRoot, parsed.pid),
    });
  }
  return table;
}

export function processTableSummary(table: readonly ProcessEntry[]): ProcessTableSummary {
  return {
    processes: table.length,
    zombies: table.filter((entry) => entry.state === "Z").length,
    threads: table.reduce((total, entry) => total + entry.threads, 0),
  };
}

function matchesRoot(entry: ProcessEntry, root: string): boolean {
  if (entry.cwd !== null && (entry.cwd === root || entry.cwd.startsWith(`${root}/`))) return true;
  if (entry.cmdline === null || entry.cmdline.length === 0) return false;
  return entry.cmdline.includes(`${root}/`) || entry.cmdline.split(" ").includes(root);
}

/** Beendet alle Prozesse, deren cwd unter `root` liegt oder deren cmdline `root` enthält (Linux,
 *  /proc). SIGKILL, weil die verwaisten Test-Worker das vorangegangene SIGTERM überlebt haben. */
export function killProcessesUnder(
  root: string,
  options?: { exclude?: readonly number[] },
): ProcessSweepResult {
  if (process.platform !== "linux") return { killed: [], matched: 0, zombies: 0 };
  const table = readProcessTable();
  const resolved = path.resolve(root);
  const protectedPids = new Set<number>([
    1,
    process.pid,
    process.ppid,
    ...(options?.exclude ?? []),
  ]);
  const killed: number[] = [];
  let matched = 0;
  for (const entry of table) {
    if (protectedPids.has(entry.pid)) continue;
    if (!matchesRoot(entry, resolved)) continue;
    matched += 1;
    try {
      process.kill(entry.pid, "SIGKILL");
      killed.push(entry.pid);
    } catch {
      // Prozess ist zwischen Erkennung und Signal beendet worden oder gehört einem fremden Nutzer.
    }
  }
  return { killed, matched, zombies: processTableSummary(table).zombies };
}
