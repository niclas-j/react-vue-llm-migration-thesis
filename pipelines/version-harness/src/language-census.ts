/**
 * Language census of a version pool: per task that is eligible under v6 and not rejected by a
 * static gate other than the size gate G7, the language class of the closure, the per-round
 * typecheck plan (or why there is none) and the G7 values. Static and read-only on the pool.
 *
 *   npm run language-census -- --direction=<vue-2-to-3|react-17-to-18> [--repo=<owner/name>] --out=<dir>
 *     [--direct-clone] [--keep-trees] [--work=<root>] [--data=<pool>]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { flag, hasFlag } from "./config.js";
import { parseVersionSymbolIdentity } from "./migration-prompt.js";
import { STATIC_GATE_DIRECTIONS, type StaticGateDirection } from "./static-gate-rules.js";
import {
  applyTestInfraFilter,
  createStaticGateContext,
  evaluateStaticGates,
  sizeGateIssues,
  type SizeGateValues,
} from "./static-gates.js";
import {
  assertNotTmp,
  eligiblePoolTasks,
  gateSymbol,
  gitTreeProvider,
  groupByRepo,
  packageRootOf,
  type TreeProvider,
} from "./static-gates-pool.js";
import { defaultRoots } from "./static-gates-cli.js";
import {
  directoryTreeReader,
  typecheckPlan,
  type LanguageClass,
  type TypecheckChecker,
  type TypecheckSkipReason,
} from "./typecheck-plan.js";

export const LANGUAGE_CENSUS_SCHEMA = "version-language-census-v1";
export const CENSUS_CAPS = [2, 3, 4] as const;

export interface LanguageCensusRow {
  repo: string;
  symbolId: string;
  stage: string;
  gateOutcome: "pass" | "flag";
  languageClass: LanguageClass;
  checker: TypecheckChecker | null;
  tsconfig: string | null;
  typecheckSkipped: TypecheckSkipReason | null;
  sizeGate: { verdict: "pass" | "reject"; reasons: string[]; values: SizeGateValues };
}

export interface LanguageCensusCount {
  languageClass: LanguageClass;
  /** Checker of the plan, or `skip:<reason>`. */
  typecheck: string;
  sizeGate: "pass" | "reject";
  uncapped: number;
  caps: Record<string, number>;
}

export interface LanguageCensusSummary {
  schemaVersion: typeof LANGUAGE_CENSUS_SCHEMA;
  direction: StaticGateDirection;
  eligibleV6: number;
  /** Rejected by a gate other than G7 (not part of the census). */
  rejectedByGates: number;
  unavailable: number;
  tasks: number;
  repos: number;
  counts: LanguageCensusCount[];
  /** Tasks with a typecheck plan that pass the size gate. */
  typecheckedWithinSize: { uncapped: number; caps: Record<string, number> };
}

const typecheckKey = (row: LanguageCensusRow): string =>
  row.checker ?? `skip:${row.typecheckSkipped}`;

/** Per repo at most `cap` tasks, size-gate passes first, then by symbol id. */
export function capRows(rows: readonly LanguageCensusRow[], cap: number): LanguageCensusRow[] {
  const capped: LanguageCensusRow[] = [];
  for (const repoRows of groupByRepo([...rows]).values()) {
    capped.push(
      ...[...repoRows]
        .sort(
          (a, b) =>
            Number(b.sizeGate.verdict === "pass") - Number(a.sizeGate.verdict === "pass") ||
            a.symbolId.localeCompare(b.symbolId),
        )
        .slice(0, cap),
    );
  }
  return capped;
}

export function summarizeLanguageCensus(
  direction: StaticGateDirection,
  rows: readonly LanguageCensusRow[],
  totals: { eligibleV6: number; rejectedByGates: number; unavailable: number },
): LanguageCensusSummary {
  const sets: Array<[string, LanguageCensusRow[]]> = CENSUS_CAPS.map((cap) => [
    String(cap),
    capRows(rows, cap),
  ]);
  const key = (row: LanguageCensusRow) =>
    `${row.languageClass}\0${typecheckKey(row)}\0${row.sizeGate.verdict}`;
  const keys = [...new Set(rows.map(key))].sort();
  const count = (set: readonly LanguageCensusRow[], wanted: string) =>
    set.filter((row) => key(row) === wanted).length;
  const counts = keys.map((wanted) => {
    const [languageClass, typecheck, sizeGate] = wanted.split("\0");
    return {
      languageClass: languageClass as LanguageClass,
      typecheck,
      sizeGate: sizeGate as "pass" | "reject",
      uncapped: count(rows, wanted),
      caps: Object.fromEntries(sets.map(([cap, set]) => [cap, count(set, wanted)])),
    };
  });
  const within = (set: readonly LanguageCensusRow[]) =>
    set.filter((row) => row.checker !== null && row.sizeGate.verdict === "pass").length;
  return {
    schemaVersion: LANGUAGE_CENSUS_SCHEMA,
    direction,
    ...totals,
    tasks: rows.length,
    repos: new Set(rows.map((row) => row.repo)).size,
    counts,
    typecheckedWithinSize: {
      uncapped: within(rows),
      caps: Object.fromEntries(sets.map(([cap, set]) => [cap, within(set)])),
    },
  };
}

export function languageCensusMarkdown(summary: LanguageCensusSummary): string {
  const caps = CENSUS_CAPS.map(String);
  const header = `| language | typecheck | size gate | uncapped | ${caps.map((cap) => `cap ${cap}`).join(" | ")} |`;
  const separator = `| --- | --- | --- | ---: | ${caps.map(() => "---:").join(" | ")} |`;
  const body = summary.counts.map(
    (row) =>
      `| ${row.languageClass} | ${row.typecheck} | ${row.sizeGate} | ${row.uncapped} | ${caps
        .map((cap) => row.caps[cap])
        .join(" | ")} |`,
  );
  const within = summary.typecheckedWithinSize;
  return [
    `# Language census ${summary.direction}`,
    "",
    `Eligible under v6: ${summary.eligibleV6}; rejected by G0–G6: ${summary.rejectedByGates}; ` +
      `trees unavailable: ${summary.unavailable}; census: ${summary.tasks} tasks in ${summary.repos} repos.`,
    "",
    header,
    separator,
    ...body,
    "",
    `Typecheck plan and size gate passed: ${within.uncapped} uncapped, ` +
      caps.map((cap) => `${within.caps[cap]} at cap ${cap}`).join(", ") +
      ".",
    "",
  ].join("\n");
}

export function languageCensus(options: {
  direction: StaticGateDirection;
  dataRoot: string;
  out: string;
  trees: TreeProvider;
  repo?: string;
  log?: (message: string) => void;
}): { rows: LanguageCensusRow[]; summary: LanguageCensusSummary } {
  const log = options.log ?? ((message: string) => console.error(message));
  const tasks = eligiblePoolTasks(options.dataRoot, options.repo);
  const rows: LanguageCensusRow[] = [];
  let rejectedByGates = 0;
  let unavailable = 0;
  const groups = groupByRepo(tasks);
  let index = 0;
  for (const [repo, repoTasks] of groups) {
    index++;
    const first = repoTasks[0].entry;
    const packageRoot = packageRootOf(options.dataRoot, repo);
    const trees = options.trees({ repo, beforeSha: first.before.sha, afterSha: first.after.sha });
    if ("unavailable" in trees) {
      unavailable += repoTasks.length;
      log(`[census] ${index}/${groups.size} ${repo}: unavailable (${trees.unavailable})`);
      continue;
    }
    try {
      const context = createStaticGateContext({
        direction: options.direction,
        beforeDir: trees.beforeDir,
        afterDir: trees.afterDir,
        packageRoot,
        beforeSha: trees.beforeSha,
        afterSha: trees.afterSha,
      });
      const reader = directoryTreeReader(trees.afterDir);
      for (const task of repoTasks) {
        const symbol = gateSymbol(task.entry, packageRoot);
        let result;
        try {
          result = evaluateStaticGates(symbol, context);
        } catch {
          unavailable++;
          continue;
        }
        if (result.outcome === "unavailable") {
          unavailable++;
          continue;
        }
        const sizeChecks = result.checks.filter(
          (check) => check.gate === "G7" && check.result === "reject",
        );
        if (result.checks.some((check) => check.result === "reject" && check.gate !== "G7")) {
          rejectedByGates++;
          continue;
        }
        const filtered = applyTestInfraFilter(symbol, new Set(result.removedByG1));
        const identity = parseVersionSymbolIdentity(task.symbolId);
        const plan = typecheckPlan({
          files: filtered.afterFiles,
          entryFile: identity.entryFile,
          packageRoot,
          reader,
        });
        rows.push({
          repo,
          symbolId: task.symbolId,
          stage: identity.stage,
          gateOutcome: result.checks.some((check) => check.result === "flag") ? "flag" : "pass",
          languageClass: plan.languageClass,
          checker: plan.plan?.checker ?? null,
          tsconfig: plan.plan?.tsconfig ?? null,
          typecheckSkipped: plan.skipped ?? null,
          sizeGate: {
            verdict: sizeChecks.length ? "reject" : "pass",
            reasons: [...new Set(sizeChecks.map((check) => check.reason))].sort(),
            values: sizeGateIssues(context, filtered).values,
          },
        });
      }
    } finally {
      trees.cleanup();
    }
    log(`[census] ${index}/${groups.size} ${repo}: ${repoTasks.length} task(s)`);
  }
  const summary = summarizeLanguageCensus(options.direction, rows, {
    eligibleV6: tasks.length,
    rejectedByGates,
    unavailable,
  });
  fs.mkdirSync(options.out, { recursive: true });
  fs.writeFileSync(
    path.join(options.out, "language-census.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""),
  );
  writeJsonAtomic(path.join(options.out, "language-census-summary.json"), summary);
  fs.writeFileSync(
    path.join(options.out, "language-census-summary.md"),
    languageCensusMarkdown(summary),
  );
  return { rows, summary };
}

const USAGE =
  "Usage: npm run language-census -- --direction=<vue-2-to-3|react-17-to-18> [--repo=<owner/name>] --out=<dir> [--direct-clone] [--keep-trees] [--work=<root>] [--data=<pool>]";

function main(): void {
  const direction = flag("direction") as StaticGateDirection | undefined;
  if (!direction || !STATIC_GATE_DIRECTIONS.includes(direction)) {
    throw new Error(`--direction expects ${STATIC_GATE_DIRECTIONS.join("|")}\n${USAGE}`);
  }
  const out = flag("out");
  if (!out) throw new Error(`--out is required\n${USAGE}`);
  const defaults = defaultRoots(direction);
  const workRoot = path.resolve(flag("work") ?? defaults.workRoot);
  const dataRoot = path.resolve(flag("data") ?? defaults.dataRoot);
  const outDir = path.resolve(out);
  assertNotTmp("--out", outDir);
  assertNotTmp("work directory", workRoot);
  const { summary } = languageCensus({
    direction,
    dataRoot,
    out: outDir,
    trees: gitTreeProvider(workRoot, {
      keepTrees: hasFlag("keep-trees"),
      directClone: hasFlag("direct-clone"),
    }),
    repo: flag("repo"),
  });
  console.error(
    `[census] ${summary.tasks} tasks, ${summary.typecheckedWithinSize.uncapped} with a typecheck plan within the size gate; report under ${outDir}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
