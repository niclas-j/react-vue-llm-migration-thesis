/**
 * Plan-Zeit-Auflösung der Scaffold-Dependencies für versiegelte Framework-Bündel ohne eigenes
 * package-lock.json.
 *
 * WARUM überhaupt: Die Seals sind eingefrorener Ground Truth und werden nie mutiert — ein Lockfile
 * nachträglich in das Bündel zu schreiben, ist ausgeschlossen. Ein lockfreies `npm install` zur
 * Laufzeit wäre die Alternative, würde denselben Plan aber bei jeder Wiederholung und jeder späteren
 * Reproduktion gegen potenziell andere Paketversionen fahren. Deshalb wird die Auflösung EINMAL zur
 * Plan-Zeit eingefroren und als hashgebundenes Artefakt in die Dependency-Inputs des Experiments
 * gelegt; der Messlauf fährt danach den bestehenden `npm ci`-Pfad gegen genau dieses Lock.
 * Netzwerkzugriff zur Plan-Zeit ist zulässig, weil die Vorbereitung außerhalb der Modellmessung
 * liegt (docs/anleitung.md).
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { hashFile, researchDataRoot, sha256 } from "../../experiment-core/src/index.js";
import { runWorkerPool } from "../../experiment-core/src/worker-pool.js";

export interface GeneratedPackageLock {
  lockfilePath: string;
  sha256: string;
  /** false, wenn npm für diesen package.json-Hash tatsächlich laufen musste. */
  cacheHit: boolean;
}

/** Persistenter Cache der Plan-Zeit-Auflösung, neben den übrigen Caches der Datenwurzel. */
export function packageLockCacheRoot(): string {
  return path.join(researchDataRoot(), "cache", "migration-package-locks");
}

/** Erzeugt in `workDir` (enthält bereits die package.json) ein package-lock.json. */
export type PackageLockRunner = (workDir: string) => { ok: boolean; stderr: string };

export const npmPackageLockRunner: PackageLockRunner = (workDir) => {
  const result = spawnSync(
    "npm",
    ["install", "--package-lock-only", "--legacy-peer-deps", "--no-audit", "--no-fund"],
    {
      cwd: workDir,
      encoding: "utf8",
      timeout: 600_000,
      env: {
        ...process.env,
        // Projekt-.npmrc-Dateien pinnen teils inkompatible Mirrors; die kanonische Registry ist
        // dieselbe Begründung wie in extractor/src/pm.ts.
        NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/",
        npm_config_registry: "https://registry.npmjs.org/",
      },
    },
  );
  return {
    ok: result.status === 0 && fs.existsSync(path.join(workDir, "package-lock.json")),
    stderr: `${result.stderr ?? ""}${result.error ? String(result.error) : ""}`.trim(),
  };
};

/**
 * Hält die erzeugten Lockfiles je package.json-Inhalt. Zwei Bündel mit identischer Scaffold-
 * package.json teilen damit Auflösung, Artefakt und Dependency-Key — ein Netzwerk-Roundtrip statt N.
 *
 * Der Cache liegt persistent in der Datenwurzel und ist über den package.json-Hash geschlüsselt;
 * eine Invalidierung entfällt damit, weil anderer Inhalt einen anderen Schlüssel ergibt.
 */
export class PackageLockStore {
  private readonly root: string;
  private readonly runner: PackageLockRunner;
  private readonly locks = new Map<string, GeneratedPackageLock>();

  constructor(options: { root?: string; runner?: PackageLockRunner } = {}) {
    this.root = options.root ?? packageLockCacheRoot();
    this.runner = options.runner ?? npmPackageLockRunner;
  }

  /** Vorab-Auflösung mehrerer Bündel; identische package.json-Inhalte laufen nur einmal. */
  async prepare(
    entries: ReadonlyArray<{ sealId: string; packageJsonPath: string }>,
    options: { concurrency?: number; progress?: (message: string) => void } = {},
  ): Promise<void> {
    const pending = new Map<string, { sealId: string; packageJsonPath: string }>();
    for (const entry of entries) {
      const key = hashFile(entry.packageJsonPath);
      if (!this.locks.has(key) && !pending.has(key)) pending.set(key, entry);
    }
    const jobs = [...pending.values()];
    if (!jobs.length) return;
    const progress = options.progress ?? (() => {});
    let done = 0;
    const pool = await runWorkerPool({
      jobs,
      concurrency: Math.max(1, options.concurrency ?? 4),
      stopOnFailure: true,
      execute: async (job) => {
        const result = ((): { ok: true; cacheHit: boolean } | { ok: false; message: string } => {
          try {
            return { ok: true, cacheHit: this.resolve(job).cacheHit };
          } catch (error) {
            return { ok: false, message: error instanceof Error ? error.message : String(error) };
          }
        })();
        done += 1;
        const zustand = result.ok ? (result.cacheHit ? " · Cache-Treffer" : " · erzeugt") : "";
        progress(`[plan] Lockfiles ${done}/${jobs.length}: ${job.sealId}${zustand}`);
        return result;
      },
      failed: (result) => !result.ok,
    });
    const failure = pool.results.find((entry) => entry.failed);
    if (failure) throw new Error((failure.result as { message: string }).message);
  }

  /** Auflösung eines Bündels; nutzt den Cache und erzeugt nur bei Bedarf. */
  resolve(entry: { sealId: string; packageJsonPath: string }): GeneratedPackageLock {
    const key = hashFile(entry.packageJsonPath);
    const cached = this.locks.get(key);
    if (cached) return { ...cached, cacheHit: true };
    const eintragDir = path.join(this.root, key);
    const lockfilePath = path.join(eintragDir, "package-lock.json");
    if (fs.existsSync(lockfilePath)) return this.merken(key, lockfilePath, true);

    // Erst vollständig neben dem Ziel erzeugen, dann umbenennen: ein abgebrochener Plan hinterlässt
    // so nie einen halben Cache-Eintrag, den ein späterer Lauf für gültig hielte.
    fs.mkdirSync(this.root, { recursive: true });
    const workDir = fs.mkdtempSync(path.join(this.root, `.unfertig-${key.slice(0, 16)}-`));
    try {
      fs.copyFileSync(entry.packageJsonPath, path.join(workDir, "package.json"));
      const result = this.runner(workDir);
      const erzeugt = path.join(workDir, "package-lock.json");
      if (!result.ok || !fs.existsSync(erzeugt)) {
        throw new Error(
          `${entry.sealId}: Lockfile-Erzeugung für ${entry.packageJsonPath} fehlgeschlagen: ${result.stderr || "npm meldete keinen Fehlertext"}`,
        );
      }
      try {
        fs.renameSync(workDir, eintragDir);
      } catch (error) {
        // Ein paralleler Prozess war schneller; sein Eintrag ist gleichwertig (gleicher Hash).
        if (!fs.existsSync(lockfilePath)) throw error;
        fs.rmSync(workDir, { recursive: true, force: true });
      }
      return this.merken(key, lockfilePath, false);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  private merken(key: string, lockfilePath: string, cacheHit: boolean): GeneratedPackageLock {
    const generated: GeneratedPackageLock = {
      lockfilePath,
      sha256: sha256(fs.readFileSync(lockfilePath, "utf8")),
      cacheHit,
    };
    this.locks.set(key, generated);
    return generated;
  }
}
