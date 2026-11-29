/**
 * Gleichförmige, richtungsgetrennte Ziehung für den 800er-Korpus.
 *
 * Anders als sample.ts verwendet dieses Werkzeug bewusst keine Stufen-, LOC- oder
 * Repositorystrata. Es hält jedoch die Vertrags-Exklusivität aufrecht: dieselbe Testdatei
 * darf innerhalb eines Repositories nicht zwei gezogene Symbole belegen.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { allGates, loadPool, type PoolEntry } from "./pool.js";
import { rng, shuffled } from "./rng.js";
import { flag, hasFlag } from "../../experiment-core/src/cli-args.js";

interface Exclusion {
  id: string;
  grund: string;
}

function integer(value: string | undefined, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`--${name} erwartet eine ganze Zahl >= 1`);
  }
  return parsed;
}

function sha256(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function main(): void {
  const args = process.argv.slice(2);
  const seed = flag("seed", args);
  const direction = flag("direction", args);
  const out = flag("out", args);
  const target = integer(flag("target", args), "target");
  const reserve = integer(flag("reserve", args), "reserve");
  const excludePath = flag("exclude", args);
  const dryRun = hasFlag("dry-run", args);
  const pools = args.filter((argument) => !argument.startsWith("--"));
  if (!seed || !direction || !out || pools.length === 0) {
    throw new Error(
      "Usage: tsx src/sample-uniform-direction.ts --seed=<seed> --direction=<richtung> --target=<n> --reserve=<n> --out=<dir> [--exclude=<json>] [--dry-run] pool1.json ...",
    );
  }
  if (reserve < target) throw new Error("--reserve muss mindestens so groß wie --target sein");

  const exclusions: Exclusion[] = excludePath
    ? JSON.parse(fs.readFileSync(excludePath, "utf8"))
    : [];
  const excluded = new Set(exclusions.map((entry) => entry.id));
  const { pool, repoMeta } = loadPool(pools);
  const directionPool = pool.filter((entry) => entry.direction === direction);
  const gatePassed = directionPool.filter((entry) => allGates(entry) && !excluded.has(entry.gid));
  const usedTests = new Map<string, Set<string>>();
  const conflicts: string[] = [];
  const selectable: PoolEntry[] = [];

  for (const entry of shuffled(gatePassed, rng(seed))) {
    const alreadyUsed = usedTests.get(entry.repo) ?? new Set<string>();
    if (entry.tests.files.some((file) => alreadyUsed.has(file))) {
      conflicts.push(entry.gid);
      continue;
    }
    for (const file of entry.tests.files) alreadyUsed.add(file);
    usedTests.set(entry.repo, alreadyUsed);
    selectable.push(entry);
  }

  const report = {
    schemaVersion: "uniform-direction-sample-v1",
    generatedAt: new Date().toISOString(),
    direction,
    seed,
    target,
    reserve,
    inputs: pools.map((file) => ({ path: path.resolve(file), sha256: sha256(file) })),
    repos: repoMeta,
    pool: {
      total: pool.length,
      directionTotal: directionPool.length,
      gatePassed: gatePassed.length,
      excluded: exclusions.length,
      contractualConflicts: conflicts.length,
      selectable: selectable.length,
    },
    exclusions,
    contractualConflicts: conflicts,
    selected: selectable.slice(0, target),
    reservePool: selectable.slice(0, reserve),
  };
  if (selectable.length < reserve) {
    throw new Error(
      `${direction}: nur ${selectable.length} vertragsdisjunkte eligible Fälle verfügbar; ${reserve} benötigt. ` +
        "Neue Such- oder Recovery-Welle erforderlich.",
    );
  }
  if (dryRun) {
    console.log(JSON.stringify(report.pool, null, 2));
    return;
  }
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "ziehung.json"), `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(
    path.join(out, "pool-snapshot.json"),
    `${JSON.stringify({ repos: repoMeta, pool: directionPool }, null, 2)}\n`,
  );
  console.error(
    `[sample-uniform-direction] ${direction}: ${target} gezogen, ${reserve - target} Nachrücker -> ${out}`,
  );
}

main();
