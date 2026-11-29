import { spawn, type SpawnSyncReturns } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export interface ChildProcessResult {
  code: number;
  signal: NodeJS.Signals | null;
  spawnError: string | null;
  aborted: boolean;
}

export function runChildProcess(options: {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
}): Promise<ChildProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    child.stdout.on("data", (chunk: Buffer) => options.onStdout?.(chunk));
    child.stderr.on("data", (chunk: Buffer) => options.onStderr?.(chunk));
    let spawnError: string | null = null;
    let aborted = false;
    const abort = (): void => {
      aborted = true;
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        // Der Prozess kann zwischen Fehlersignal und Abbruch bereits selbst geendet haben.
      }
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (error) => {
      spawnError = error.message;
    });
    child.on("close", (code, signal) => {
      options.signal?.removeEventListener("abort", abort);
      resolve({ code: code ?? (aborted ? 130 : 1), signal, spawnError, aborted });
    });
  });
}

export interface SpawnCollectOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBuffer?: number;
  killSignal?: NodeJS.Signals;
  /** Räumt die Prozessgruppe auch nach regulärem Exit ab (Standard). */
  reapGroupOnExit?: boolean;
  /** Ends the run like the time limit as soon as a live process stops writing its heartbeat. */
  stall?: StallWatch;
}

/**
 * Heartbeat contract: every watched process rewrites `<heartbeatDir>/<pid>` about once per second
 * from its event loop; liveness is the file's mtime. A process whose event loop is blocked keeps
 * its file but no longer touches it.
 */
export interface StallWatch {
  heartbeatDir: string;
  stallMs: number;
  /** Default 1000. */
  pollMs?: number;
}

export interface StallDetection {
  pid: number;
  silentMs: number;
}

export interface StallObservation {
  /** Largest heartbeat age seen over live processes, 0 if none ever wrote a heartbeat. */
  maxHeartbeatGapMs: number;
  /** Set when the stall rule ended the run. */
  stall?: StallDetection;
}

export type SpawnCollectResult = SpawnSyncReturns<string> & {
  /** Only with `options.stall`. */
  stallObservation?: StallObservation;
};

const DEFAULT_STALL_POLL_MS = 1_000;

// kill(pid, 0) also succeeds for a zombie; a worker killed by its runner and not yet reaped (or
// reparented to a PID 1 that never reaps) would otherwise count as a silent live process.
function isLiveProcess(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return false;
  }
}

/** One pass over the heartbeat directory; dead pids and vanished files are ignored. */
export function inspectHeartbeats(
  heartbeatDir: string,
  now: number = Date.now(),
): StallDetection | null {
  let names: string[];
  try {
    names = fs.readdirSync(heartbeatDir);
  } catch {
    return null;
  }
  let oldest: StallDetection | null = null;
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(path.join(heartbeatDir, name)).mtimeMs;
    } catch {
      continue;
    }
    const pid = Number(name);
    if (!isLiveProcess(pid)) continue;
    const silentMs = Math.max(0, Math.round(now - mtimeMs));
    if (!oldest || silentMs > oldest.silentMs) oldest = { pid, silentMs };
  }
  return oldest;
}

const DEFAULT_MAX_BUFFER = 1024 * 1024;

function spawnErrnoError(code: string, errno: number, command: string): NodeJS.ErrnoException {
  const error = new Error(`spawnSync ${command} ${code}`) as NodeJS.ErrnoException;
  error.code = code;
  error.errno = errno;
  error.syscall = `spawnSync ${command}`;
  error.path = command;
  return error;
}

/**
 * Asynchroner Ersatz für `spawnSync` mit identischem Ergebnisobjekt. Ein hängender Testlauf
 * blockiert damit nur seinen eigenen Worker statt des gesamten Event-Loops — sonst laufen die
 * Stream-Watchdogs aller parallelen LLM-Calls mit ins Timeout.
 */
export function spawnCollect(
  command: string,
  args: string[],
  options: SpawnCollectOptions = {},
): Promise<SpawnCollectResult> {
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const killSignal = options.killSignal ?? "SIGTERM";
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      // Eigene Prozessgruppe: der Kill beim Timeout muss auch die Enkel (Testrunner-Forks) treffen.
      detached: process.platform !== "win32",
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let spawnError: NodeJS.ErrnoException | null = null;
    let killedBy: "timeout" | "overflow" | null = null;
    let timer: NodeJS.Timeout | null = null;
    let stallTimer: NodeJS.Timeout | null = null;
    const stallObservation: StallObservation | undefined = options.stall
      ? { maxHeartbeatGapMs: 0 }
      : undefined;

    const killGroup = (): void => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, killSignal);
        else child.kill(killSignal);
      } catch {
        // Der Prozess kann zwischen Auslöser und Kill bereits selbst geendet sein.
      }
    };
    const collect = (
      stream: NodeJS.ReadableStream,
      sink: Buffer[],
      bytes: () => number,
      addBytes: (value: number) => void,
    ): void => {
      stream.on("data", (chunk: Buffer) => {
        if (killedBy === "overflow") return;
        sink.push(chunk);
        addBytes(chunk.length);
        if (bytes() <= maxBuffer) return;
        killedBy = "overflow";
        killGroup();
      });
    };
    collect(
      child.stdout,
      stdout,
      () => stdoutBytes,
      (value) => (stdoutBytes += value),
    );
    collect(
      child.stderr,
      stderr,
      () => stderrBytes,
      (value) => (stderrBytes += value),
    );
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (killedBy) return;
        killedBy = "timeout";
        killGroup();
      }, options.timeoutMs);
    }
    if (options.stall && stallObservation) {
      const { heartbeatDir, stallMs } = options.stall;
      stallTimer = setInterval(() => {
        if (killedBy) return;
        const oldest = inspectHeartbeats(heartbeatDir);
        if (!oldest) return;
        stallObservation.maxHeartbeatGapMs = Math.max(
          stallObservation.maxHeartbeatGapMs,
          oldest.silentMs,
        );
        if (oldest.silentMs <= stallMs) return;
        // Same representation as the time limit: callers classify the run as a timeout.
        killedBy = "timeout";
        stallObservation.stall = oldest;
        killGroup();
      }, options.stall.pollMs ?? DEFAULT_STALL_POLL_MS);
    }
    child.on("error", (error) => {
      spawnError = error as NodeJS.ErrnoException;
    });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      if (stallTimer) clearInterval(stallTimer);
      const pid = child.pid ?? 0;
      // Auch ein sauber beendetes npm hinterlässt Enkel (tsc, esbuild-Service, Testrunner-Worker),
      // die ohne Elternprozess auf PID 1 umgehängt werden und das PID-Kontingent aufzehren.
      if ((options.reapGroupOnExit ?? true) && !killedBy && pid && process.platform === "linux") {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // ESRCH: die Gruppe ist leer, es gibt nichts abzuräumen.
        }
      }
      if (spawnError) {
        resolve({
          pid,
          output: [null, null, null],
          stdout: null as unknown as string,
          stderr: null as unknown as string,
          status: null,
          signal: null,
          error: spawnError,
          ...(stallObservation ? { stallObservation } : {}),
        });
        return;
      }
      const out = Buffer.concat(stdout).toString("utf8");
      const err = Buffer.concat(stderr).toString("utf8");
      // spawnSync meldet bei Timeout/Overflow status null und das konfigurierte killSignal.
      const aborted = killedBy !== null;
      const errno = killedBy === "timeout" ? -110 : -105;
      resolve({
        pid,
        output: [null, out, err],
        stdout: out,
        stderr: err,
        status: aborted ? null : code,
        signal: aborted ? killSignal : signal,
        error: aborted
          ? spawnErrnoError(killedBy === "timeout" ? "ETIMEDOUT" : "ENOBUFS", errno, command)
          : undefined,
        ...(stallObservation ? { stallObservation } : {}),
      });
    });
  });
}

export function createLinePrefixer(
  prefix: string,
  target: NodeJS.WritableStream,
): {
  write(chunk: Buffer | string): void;
  end(): void;
} {
  let pending = "";
  return {
    write(chunk) {
      pending += chunk.toString();
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) target.write(`${prefix}${line}\n`);
    },
    end() {
      if (pending) target.write(`${prefix}${pending}\n`);
      pending = "";
    },
  };
}
