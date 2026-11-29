import * as fs from "node:fs";
import { isRepoSlug } from "./config.js";
import { staticGateRulesSha256 } from "./static-gate-rules.js";

/**
 * Repositories whose symbols are re-extracted although `symbols.json` is current: the explicit
 * `--reextract=<repo,…>` list plus every repository with a `closureChangedByG1` row in the given
 * static-gate dry-run reports (`--reextract-g1=<static-gates-report.jsonl,…>`). Eligibility of the
 * re-extracted symbols is then evaluated afresh; unchanged symbols keep their evidence. A report
 * evaluated under other static-gate rules than the current ones is refused: its G1 changes may no
 * longer hold.
 */
export function reextractRepositories(options: { repos?: string; reports?: string }): Set<string> {
  const repos = new Set(
    (options.repos ?? "")
      .split(",")
      .map((repo) => repo.trim())
      .filter(Boolean),
  );
  const currentRules = staticGateRulesSha256();
  for (const report of (options.reports ?? "").split(",").filter(Boolean)) {
    for (const line of fs.readFileSync(report, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row.rulesSha256 !== currentRules) {
        throw new Error(
          `static-gate report ${report} was evaluated under rules ${String(row.rulesSha256 ?? "unknown").slice(0, 12)}, ` +
            `current rules are ${currentRules.slice(0, 12)}; rerun the dry run first`,
        );
      }
      if (row.closureChangedByG1 === true && typeof row.repo === "string") repos.add(row.repo);
    }
  }
  for (const repo of repos) {
    if (!isRepoSlug(repo)) throw new Error(`invalid repository in re-extraction list: ${repo}`);
  }
  return repos;
}

/** Re-extraction repositories absent from the candidate manifest: nothing is re-extracted for them. */
export function reextractRepositoriesWithoutCandidate(
  repos: ReadonlySet<string>,
  candidates: readonly { full_name: string }[],
): string[] {
  const known = new Set(candidates.map((candidate) => candidate.full_name));
  return [...repos].filter((repo) => !known.has(repo)).sort();
}
