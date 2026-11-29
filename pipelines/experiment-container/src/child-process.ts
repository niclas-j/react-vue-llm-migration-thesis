import { spawn } from "node:child_process";

export interface InheritedExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/** Startet einen Kindprozess mit durchgereichtem stdio und meldet dessen Ende unverändert. */
export function spawnInherit(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<InheritedExit> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

/** Führt `main` aus und beendet den Prozess mit Code 1, sobald ein Fehler durchschlägt. */
export function runCli(main: () => unknown): void {
  void Promise.resolve()
    .then(main)
    .catch((error: unknown) => {
      console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
      process.exit(1);
    });
}
