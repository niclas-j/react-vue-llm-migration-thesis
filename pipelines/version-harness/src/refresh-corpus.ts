/** Zustandsbasierter Flow: Repositoryprüfung → Symbole → Gates → Freeze → Dataset-Index. */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { flag, hasFlag, num } from "./config.js";
import { frameworkSpec } from "./framework-spec.js";
import { resolveGitProvenance } from "./provenance.js";
import type { Framework } from "./types.js";
import { researchCandidatesRoot, versionWorkRoot } from "../../experiment-core/src/data-paths.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(PKG_ROOT, "..", "..");

interface Direction {
  id: Framework;
  data: string;
  work: string;
  candidates: string;
  seed: string;
}

function direction(id: Framework): Direction {
  const spec = frameworkSpec(id);
  const data = path.join(researchCandidatesRoot(), "version-migrations", spec.slug);
  return {
    id,
    data,
    work: id === "vue" ? versionWorkRoot() : path.join(versionWorkRoot(), spec.slug),
    candidates: `${data}/candidates.json`,
    seed: `${spec.slug}-automatic-all-v1`,
  };
}

const DIRECTIONS = [direction("vue"), direction("react")];

function runScript(script: string, args: string[], dryRun: boolean): Promise<number> {
  const rendered = `npm run ${script} -- ${args.join(" ")}`;
  console.error(`[corpus:refresh] ${rendered}`);
  if (dryRun) return Promise.resolve(0);
  return new Promise((resolve) => {
    const child = spawn("npm", ["run", script, "--", ...args], {
      cwd: PKG_ROOT,
      env: { ...process.env, CI: "true" },
      stdio: "inherit",
    });
    child.on("error", () => resolve(1));
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function refresh(
  direction: Direction,
  concurrency: number,
  dryRun: boolean,
): Promise<boolean> {
  const common = [
    `--data=${direction.data}`,
    `--work=${direction.work}`,
    `--candidates=${direction.candidates}`,
  ];
  const batchCode = await runScript(
    "batch",
    [
      "--stage=all",
      "--pipeline",
      "--pending-only",
      "--prune-rejected",
      "--dispose-worktrees",
      `--concurrency=${concurrency}`,
      ...common,
    ],
    dryRun,
  );
  if (batchCode !== 0) {
    console.error(
      `[corpus:refresh] ${direction.id}: offene Fehler sind gespeichert; Freeze wird ausgelassen, nächste Richtung folgt`,
    );
    return false;
  }
  const sampleCode = await runScript(
    "sample",
    [
      `--framework=${direction.id}`,
      "--all",
      `--seed=${direction.seed}`,
      "--archive-existing=auto",
      `--data=${direction.data}`,
      `--work=${direction.work}`,
    ],
    dryRun,
  );
  if (sampleCode !== 0) {
    console.error(
      `[corpus:refresh] ${direction.id}: Freeze fehlgeschlagen; Diagnoseartefakte bleiben erhalten`,
    );
    return false;
  }
  return true;
}

async function main(): Promise<void> {
  const requested = (flag("direction") ?? "all").toLowerCase();
  if (!["all", "vue", "react"].includes(requested)) {
    throw new Error("--direction erwartet all|vue|react");
  }
  const concurrency = num("concurrency") ?? 2;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("--concurrency muss eine ganze Zahl >=1 sein");
  }
  const dryRun = hasFlag("dry-run");
  const git = resolveGitProvenance(REPO_ROOT);
  const selected = DIRECTIONS.filter(
    (direction) => requested === "all" || requested === direction.id,
  );
  for (const direction of selected) {
    const manifest = path.resolve(REPO_ROOT, direction.candidates);
    if (!fs.existsSync(manifest)) {
      throw new Error(`Kandidatenmanifest für ${direction.id} fehlt: ${direction.candidates}`);
    }
  }
  console.error(
    `[corpus:refresh] START: ${selected.map((entry) => entry.id).join(", ")}, concurrency=${concurrency}, sha=${git.sha.slice(0, 12)}, dryRun=${dryRun}`,
  );
  let allComplete = true;
  const completed: Direction[] = [];
  for (const direction of selected) {
    const complete = await refresh(direction, concurrency, dryRun);
    if (complete) completed.push(direction);
    allComplete = complete && allComplete;
  }
  let datasetIndex: string | null = null;
  if (requested === "all" && allComplete) {
    const indexCode = await runScript("dataset:index", [], dryRun);
    if (indexCode !== 0) {
      throw new Error(`dataset:index wurde mit Exitcode ${indexCode} beendet`);
    }
    datasetIndex = path.join(researchCandidatesRoot(), "version-migrations", "dataset-index.json");
  }

  if (completed.length) {
    const ingestArguments = completed.flatMap((entry) => [`--root=${entry.data}`]);
    if (datasetIndex) ingestArguments.push(`--index=${datasetIndex}`);
    ingestArguments.push(`--git-sha=${git.sha}`, `--git-dirty=${git.dirty}`);
    const ingestCode = await runScript("result-store:ingest-corpus", ingestArguments, dryRun);
    if (ingestCode !== 0) {
      throw new Error(
        `Corpus-Ingestion wurde mit Exitcode ${ingestCode} beendet; die Freeze-Artefakte bleiben erhalten`,
      );
    }
  }

  if (requested === "all" && allComplete) {
    const checkpointCode = await runScript(
      "result-store:checkpoint",
      ["--reason=corpus-refresh"],
      dryRun,
    );
    if (checkpointCode !== 0) {
      throw new Error(
        `db:checkpoint wurde mit Exitcode ${checkpointCode} beendet; der lokale Corpus und die Ingestion bleiben erhalten`,
      );
    }
    console.error("[corpus:refresh] ENDE: Korpora und Dataset-Index sind konsistent eingefroren");
  } else if (!allComplete) {
    console.error(
      "[corpus:refresh] ENDE MIT OFFENEN FEHLERN: alle Richtungen wurden bearbeitet; erneuter Aufruf versucht nur offene Zustände",
    );
    process.exitCode = 1;
  } else {
    console.error(
      "[corpus:refresh] ENDE: Richtung eingefroren; gemeinsamer Dataset-Index folgt nach --direction=all",
    );
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
