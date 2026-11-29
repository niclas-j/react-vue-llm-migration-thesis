import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type InfrastructureFailureKind =
  | "filesystem-write-error"
  | "memory-pressure"
  | "test-timeout"
  | "output-overflow"
  | "process-signal"
  | "process-spawn-error"
  | "report-error"
  | "thread-exhaustion";

export class InfrastructureError extends Error {
  constructor(
    public readonly kind: InfrastructureFailureKind,
    message: string,
  ) {
    super(message);
    this.name = "InfrastructureError";
  }
}

const FILESYSTEM_ERROR =
  /\b(?:EDQUOT|ENOSPC|EIO|EROFS|EMFILE|ENFILE)\b|disk quota exceeded|no space left on device|unknown error, write|unknown system error\s*-122|could not write pid to lock file/i;
const MEMORY_ERROR = /\bENOMEM\b|heap out of memory|out of memory|oom-kill|cannot allocate memory/i;

/**
 * Zeichen dafür, dass der Kernel keinen weiteren Prozess/Thread mehr vergibt (PID-Limit der
 * Cgroup erschöpft). Anders als echte Infrastrukturfehler ist das ein vorübergehender Zustand.
 */
export const FORK_PRESSURE =
  /\bEAGAIN\b|errno=11\b|Resource temporarily unavailable|pthread_create|uv_thread_create|cannot fork|failed to create new OS thread|spawnSync \S+ EAGAIN/i;

export function isForkPressure(text: string | null | undefined): boolean {
  return typeof text === "string" && FORK_PRESSURE.test(text);
}

/** Node bricht beim Anlegen eines Plattform-Threads ab, wenn das PID-Kontingent der Cgroup
 *  erschöpft ist — der Prozess stirbt vor der ersten Diagnose. */
const TOOLCHAIN_THREAD_CRASH = /uv_thread_create/;
const NODE_ABORT = /Aborted \(core dumped\)/;
const NATIVE_STACK_TRACE = /Native stack trace/;
/** Auswertbare tsc-Diagnose: `pfad(zeile,spalte): error TSxxxx`. Bewusst nicht identisch mit der
 *  gleichnamigen Regex in migration-task-runner.ts — dort gilt die Messregel der Retro-
 *  Reklassifikation, die hier nicht nachgezogen werden darf. */
const TSC_ERROR_LINE = /\(\d+,\d+\): error TS\d+/;

function hasCrashSignature(output: string): boolean {
  if (TOOLCHAIN_THREAD_CRASH.test(output)) return true;
  return NODE_ABORT.test(output) && NATIVE_STACK_TRACE.test(output);
}

/**
 * Nur die eindeutigen Absturzsignaturen der Node-Laufzeit, ohne Statusauswertung. Für Aufrufer,
 * die einen gescheiterten Prozess nicht allein aus `status === null` als Umgebungsfehler werten
 * dürfen — ein signalgekillter Testlauf kann ebenso am generierten Code liegen (z. B. OOM).
 */
export function isInfrastructureCrashSignature(output: string): boolean {
  return !TSC_ERROR_LINE.test(output) && hasCrashSignature(output);
}

/**
 * Entscheidet für einen gescheiterten Toolchain-Aufruf (typecheck/build), ob die Ausführungs-
 * umgebung abgestürzt ist statt der geprüfte Code zu scheitern. Bewusst eng gefasst: die
 * harnessseitigen Abbrüche Timeout und Output-Overflow sind legitime Fehlschläge, und sobald der
 * Lauf echte TS-Diagnosen ausgegeben hat, liegt ein Befund über den Code vor — auch wenn der
 * Prozess anschließend zusätzlich abgestürzt ist.
 */
export function isInfrastructureFailure(
  output: string,
  status: number | null,
  abortCode?: string | null,
): boolean {
  if (abortCode === "ETIMEDOUT" || abortCode === "ENOBUFS") return false;
  if (TSC_ERROR_LINE.test(output)) return false;
  return hasCrashSignature(output) || status === null;
}

export function classifyInfrastructureFailure(input: {
  spawnErrorCode?: string | null;
  signal?: NodeJS.Signals | null;
  stderr?: string;
  reportPresent: boolean;
  reportParsed: boolean;
}): InfrastructureFailureKind | null {
  const code = input.spawnErrorCode ?? "";
  const diagnostic = `${code}\n${input.stderr ?? ""}`;
  if (MEMORY_ERROR.test(diagnostic)) return "memory-pressure";
  if (FILESYSTEM_ERROR.test(diagnostic)) return "filesystem-write-error";
  if (
    /browser:\s*\S+\s+was not found on your system or is not supported by cypress/i.test(diagnostic)
  )
    return "process-spawn-error";
  if (
    /spawn(?:Sync)?\s+\S+\s+ENOENT|can't find python executable|python(?:2)?(?: executable)? (?:was )?not found/i.test(
      diagnostic,
    )
  )
    return "process-spawn-error";
  if (code === "ETIMEDOUT") return "test-timeout";
  if (code === "ENOBUFS") return "output-overflow";
  // Vor dem Signalzweig, aber nach Timeout/Overflow: die Shell reicht ein SIGABRT der Node-Laufzeit
  // als Exit-Code 134 ohne Signal durch — dieser Absturz bliebe sonst unklassifiziert.
  if (isInfrastructureCrashSignature(input.stderr ?? "")) return "thread-exhaustion";
  if (input.signal) return "process-signal";
  if (code) return "process-spawn-error";
  if (input.reportPresent && !input.reportParsed) return "report-error";
  return null;
}

export function infrastructureDiagnostic(kind: InfrastructureFailureKind, detail: string): string {
  const compact = detail.trim().slice(0, 4000) || "keine Prozessdiagnose verfügbar";
  return `[INFRASTRUKTURFEHLER:${kind}] Experiment sofort abgebrochen. Ursache beheben und erst danach mit einem neuen bzw. explizit fortgesetzten Lauf starten.\n${compact}`;
}

export function formatInfrastructureAbort(error: unknown): string {
  if (error instanceof InfrastructureError) return error.message;
  const detail = error instanceof Error ? error.stack || error.message : String(error);
  return `[HARNESS-/INFRASTRUKTURFEHLER] Experiment sofort abgebrochen. Keine weitere Aufgabe wird gestartet.\n${detail}`;
}

export const DEFAULT_HARNESS_TMP_RETENTION_DAYS = 7;
export const DEFAULT_HARNESS_DISK_RESERVE_BYTES = 10 * 1024 ** 3;
/** [DECISION/setup] Ein serieller Node-Testprozess benötigt unterhalb dieser Reserve keinen Start. */
export const DEFAULT_HARNESS_MEMORY_RESERVE_BYTES = 4 * 1024 ** 3;

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Räumt Rückstände früherer Läufe im Scratch-Root. Für fremde Einträge rein altersbasiert, weil der
 * Harness kein Prozessregister über parallele Läufe führt: ein noch laufender Lauf berührt seine
 * Caches fortlaufend, liegt also nie jenseits der Frist. Prozess-Scratch (`session-<pid>`) trägt die
 * Zuordnung dagegen im Namen und verschwindet unabhängig vom Alter, sobald der Prozess endet.
 * Fehler sind bewusst nicht fatal — ein Experiment darf niemals an der Aufräumarbeit scheitern.
 */
export function pruneHarnessTempEntries(root: string, retentionDays: number): string[] {
  const cutoff =
    Number.isFinite(retentionDays) && retentionDays > 0
      ? Date.now() - retentionDays * 24 * 60 * 60 * 1000
      : null;
  const removed: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return removed;
  }
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    try {
      const session = entry.name.match(/^session-(\d+)$/);
      if (session) {
        if (processIsAlive(Number(session[1]))) continue;
      } else if (cutoff === null || fs.lstatSync(target).mtimeMs >= cutoff) {
        continue;
      }
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(target);
    } catch {
      // Fremde oder gesperrte Einträge bleiben liegen; der Scratch-GC räumt sie später.
    }
  }
  return removed;
}

function resolveRetentionDays(): number {
  const raw = process.env.HARNESS_TMP_RETENTION_DAYS?.trim();
  if (!raw) return DEFAULT_HARNESS_TMP_RETENTION_DAYS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_HARNESS_TMP_RETENTION_DAYS;
}

/**
 * Verwendet absichtlich nicht das ambient gesetzte /tmp: Auf dem Ausführungsserver kann dessen
 * Benutzerquota erschöpft sein, obwohl df noch freien Platz meldet. HARNESS_TMPDIR erlaubt eine
 * explizite Alternative; ansonsten ist /var/tmp der deterministische Harness-Standard.
 */
export function harnessTempBase(): string {
  return process.env.HARNESS_TMPDIR?.trim() || "/var/tmp";
}

export function prepareHarnessTempEnvironment(): string {
  const base = harnessTempBase();
  const uid = typeof process.getuid === "function" ? process.getuid() : os.userInfo().username;
  const tempRoot = path.join(base, `masterarbeit-harness-${uid}`);
  const tempDir = path.join(tempRoot, `session-${process.pid}`);
  const probe = path.join(tempDir, `.write-probe-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
    pruneHarnessTempEntries(tempRoot, resolveRetentionDays());
    fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    const payload = Buffer.alloc(1024 * 1024, 0x5a);
    fs.writeFileSync(probe, payload);
    const stat = fs.statSync(probe);
    if (stat.size !== payload.length) throw new Error(`Write-Probe unvollständig: ${stat.size}`);
    fs.rmSync(probe, { force: true });
  } catch (error) {
    try {
      fs.rmSync(probe, { force: true });
    } catch {
      // Die ursprüngliche Diagnose ist maßgeblich.
    }
    throw new InfrastructureError(
      "filesystem-write-error",
      infrastructureDiagnostic(
        "filesystem-write-error",
        `Temporärverzeichnis ${tempDir} ist nicht zuverlässig beschreibbar: ${String(error)}`,
      ),
    );
  }
  process.once("exit", () => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Beim nächsten Harness-Start wird eine abgebrochene Session erkannt und entfernt.
    }
  });
  process.env.TMPDIR = tempDir;
  process.env.TMP = tempDir;
  process.env.TEMP = tempDir;
  return tempDir;
}

export function assertHarnessDiskReserve(
  directory: string,
  stage: string,
  reserveBytes = DEFAULT_HARNESS_DISK_RESERVE_BYTES,
): void {
  const stat = fs.statfsSync(directory, { bigint: true });
  const availableBytes = Number(stat.bavail * stat.bsize);
  if (availableBytes >= reserveBytes) return;
  throw new InfrastructureError(
    "filesystem-write-error",
    infrastructureDiagnostic(
      "filesystem-write-error",
      `Plattenschutz vor ${stage}: frei=${(availableBytes / 1024 ** 3).toFixed(1)} GiB, erforderliche Reserve=${(reserveBytes / 1024 ** 3).toFixed(1)} GiB.`,
    ),
  );
}

export function availableHarnessMemoryBytes(
  meminfo = (() => {
    try {
      return fs.readFileSync("/proc/meminfo", "utf8");
    } catch {
      return "";
    }
  })(),
): number {
  const availableKiB = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB$/m)?.[1];
  return availableKiB ? Number(availableKiB) * 1024 : os.freemem();
}

export function assertHarnessMemoryReserve(
  stage: string,
  reserveBytes = DEFAULT_HARNESS_MEMORY_RESERVE_BYTES,
  availableBytes = availableHarnessMemoryBytes(),
): void {
  if (availableBytes >= reserveBytes) return;
  throw new InfrastructureError(
    "memory-pressure",
    infrastructureDiagnostic(
      "memory-pressure",
      `RAM-Schutz vor ${stage}: verfügbar=${(availableBytes / 1024 ** 3).toFixed(1)} GiB, erforderliche Reserve=${(reserveBytes / 1024 ** 3).toFixed(1)} GiB.`,
    ),
  );
}
