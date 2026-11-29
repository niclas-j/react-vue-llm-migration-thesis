/**
 * Einziger Cache-Lock des Pakets. Zuvor existierten zwei Implementierungen (mkdir-Lock in
 * prepare-dependencies.ts, O_EXCL-Datei-Lock in stage-dependency-inputs.ts) mit
 * auseinanderlaufenden Stale- und Timeout-Werten; Deadlock- und Stale-Fehler mussten doppelt
 * analysiert werden. Die Politik bleibt je Aufrufer konfigurierbar.
 */
import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";

const WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

export interface CacheLockOptions {
  /** Ab diesem Alter gilt ein Lock als verwaist und wird entfernt. */
  staleMs: number;
  /** Ohne Angabe wird unbegrenzt gewartet. */
  timeoutMs?: number;
  /** Pollintervall beim Warten auf einen gehaltenen Lock. */
  pollMs?: number;
}

export function withCacheLock<T>(lockPath: string, options: CacheLockOptions, action: () => T): T {
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = options.timeoutMs === undefined ? null : Date.now() + options.timeoutMs;
  for (;;) {
    try {
      const descriptor = openSync(
        lockPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      );
      writeFileSync(descriptor, `${process.pid}\n`);
      closeSync(descriptor);
      break;
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      let heldSinceMs: number;
      try {
        heldSinceMs = statSync(lockPath).mtimeMs;
      } catch (statError: any) {
        if (statError?.code === "ENOENT") continue;
        throw statError;
      }
      if (Date.now() - heldSinceMs > options.staleMs) {
        // rmSync statt unlinkSync: entfernt auch einen Verzeichnis-Lock aus der frueheren
        // mkdir-Variante, falls einer im Cache liegen geblieben ist.
        rmSync(lockPath, { recursive: true, force: true });
        continue;
      }
      if (deadline !== null && Date.now() >= deadline) {
        throw new Error(`Timeout beim Cache-Lock: ${lockPath}`);
      }
      Atomics.wait(WAIT_ARRAY, 0, 0, options.pollMs ?? 100);
    }
  }
  try {
    return action();
  } finally {
    rmSync(lockPath, { recursive: true, force: true });
  }
}
