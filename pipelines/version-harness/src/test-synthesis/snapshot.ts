/**
 * Snapshot filter for generated candidate files, same rule as the cross-framework synthesis
 * (`harness/synthese/synthesize.ts`, `removeSnapshotTests`): a snapshot assertion without a stored
 * reference writes its snapshot on the first run and passes in every fresh workspace, so it can
 * neither fail on the after state nor on a stored solution.
 */
import { countTestCases, listTestCases, pruneFailingTests } from "./prune.js";

const SNAPSHOT_CALL =
  /\.(?:toMatchSnapshot|toMatchInlineSnapshot|toMatchFileSnapshot|toThrowErrorMatchingSnapshot|toThrowErrorMatchingInlineSnapshot)\s*\(/;

export interface SnapshotFilterResult {
  code: string;
  removedTitles: string[];
  rejected: string | null;
}

/** Removes tests with snapshot calls; a call that cannot be removed cleanly rejects the file. */
export function removeSnapshotTests(code: string): SnapshotFilterResult {
  if (!SNAPSHOT_CALL.test(code)) return { code, removedTitles: [], rejected: null };
  const affected = listTestCases(code).filter((block) => SNAPSHOT_CALL.test(block.text));
  if (affected.some((block) => block.title === null)) {
    return {
      code,
      removedTitles: [],
      rejected: "snapshot call in a test with a dynamic title cannot be removed",
    };
  }
  const pruned = pruneFailingTests(
    code,
    affected.map((block) => block.title as string),
  );
  if (SNAPSHOT_CALL.test(pruned.code)) {
    return {
      code,
      removedTitles: pruned.removed,
      rejected: "snapshot call outside removable test blocks",
    };
  }
  if (countTestCases(pruned.code) === 0) {
    return {
      code: pruned.code,
      removedTitles: pruned.removed,
      rejected: "candidate consists of snapshot tests only",
    };
  }
  return { code: pruned.code, removedTitles: pruned.removed, rejected: null };
}
