import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { applyPromotionPlan, buildPromotionPlan } from "./artifact-promotion.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");

function values(name: string): string[] {
  const prefix = `--${name}=`;
  return process.argv
    .slice(2)
    .filter((arg) => arg.startsWith(prefix))
    .map((arg) => arg.slice(prefix.length));
}

function has(name: string): boolean {
  return process.argv.slice(2).includes(`--${name}`);
}

const USAGE = `Usage: npm run artifacts:promote -- --work=<pfad> [--work=<pfad>] --dry-run|--apply

Promotet kompakte Experiment- und Qualification-Evidenz aus getrennten Work-Wurzeln.
Abweichende bestehende Ziele oder Hashfehler brechen vor der ersten Zielveroeffentlichung ab.`;

function main(): void {
  if (has("help") || has("h")) {
    console.log(USAGE);
    return;
  }
  const dryRun = has("dry-run");
  const apply = has("apply");
  if (dryRun === apply) throw new Error("Genau eines von --dry-run oder --apply ist erforderlich");
  const workRoots = values("work").map((value) =>
    path.isAbsolute(value) ? value : path.resolve(REPO_ROOT, value),
  );
  const plan = buildPromotionPlan({ repoRoot: REPO_ROOT, workRoots });
  console.log(
    JSON.stringify(
      {
        mode: dryRun ? "dry-run" : "apply",
        workRoots: plan.workRoots,
        counts: plan.counts,
        warnings: plan.warnings,
      },
      null,
      2,
    ),
  );
  if (dryRun) return;
  const result = applyPromotionPlan(plan);
  console.log(
    JSON.stringify(
      {
        created: result.created.length,
        unchanged: result.unchanged.length,
        refreshedManifests: result.refreshedManifests.length,
      },
      null,
      2,
    ),
  );
}

try {
  main();
} catch (error) {
  console.error((error as Error).stack ?? String(error));
  process.exit(1);
}
