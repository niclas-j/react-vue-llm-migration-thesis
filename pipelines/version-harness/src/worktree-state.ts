import * as fs from "node:fs";
import * as path from "node:path";
import { LEGACY_VALIDATION_POLICY_VERSION, VALIDATION_POLICY_VERSION } from "./harness-policy.js";
import { resolvePackageManagerRoot } from "./validation-environment.js";

function materializedGitWorktree(directory: string): boolean {
  return fs.existsSync(directory) && fs.existsSync(path.join(directory, ".git"));
}

function installedWorktreeReady(
  workdir: string,
  side: "before" | "after",
  packageRoot: string,
): boolean {
  const tree = path.join(workdir, side);
  const packageDir = path.resolve(tree, packageRoot);
  if (
    !materializedGitWorktree(tree) ||
    (packageDir !== tree && !packageDir.startsWith(tree + path.sep)) ||
    !fs.existsSync(path.join(packageDir, "package.json"))
  ) {
    return false;
  }
  const managerRoot = resolvePackageManagerRoot(tree, packageDir);
  if (!fs.existsSync(path.join(managerRoot, "node_modules"))) return false;
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(managerRoot, ".vh-installed"), "utf8"));
    return (
      [VALIDATION_POLICY_VERSION, LEGACY_VALIDATION_POLICY_VERSION].includes(
        marker.policyVersion,
      ) && marker.packageManagerRoot === path.relative(tree, managerRoot)
    );
  } catch {
    return false;
  }
}

/** Eine gecachte Validation belegt das Paar, hält ihre temporären Git-Worktrees aber nicht am Leben. */
export function validationWorktreesPresent(workdir: string): boolean {
  return ["before", "after"].every((side) => materializedGitWorktree(path.join(workdir, side)));
}

/** Eligibility benötigt zusätzlich die policygebundene Installation des Nachher-Baums. */
export function eligibilityWorktreesReady(workdir: string, packageRoot: string): boolean {
  return (
    validationWorktreesPresent(workdir) && installedWorktreeReady(workdir, "after", packageRoot)
  );
}

/** Die Synthese misst beide Referenzstände und benötigt daher zwei getrennte Installationen. */
export function synthesisWorktreesReady(workdir: string, packageRoot: string): boolean {
  return (
    installedWorktreeReady(workdir, "before", packageRoot) &&
    installedWorktreeReady(workdir, "after", packageRoot)
  );
}
