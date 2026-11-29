/**
 * Materialisiert einen `git worktree` an einem festen Commit. Die Git-Aufrufe sind injiziert, damit
 * die Regel „kaputter Baum wird neu gebaut, abweichender Stand bleibt ein Fehler" ohne die
 * Prozessinfrastruktur der Validierung prüfbar bleibt.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export interface WorktreeGit {
  add(tree: string, sha: string): { status: number | null; stderr: string };
  head(tree: string): { status: number | null; sha: string };
  prune(): void;
}

export function materializeWorktree(
  git: WorktreeGit,
  workdir: string,
  label: "before" | "after",
  ref: string,
  sha: string,
  force: boolean,
): string {
  const tree = path.join(workdir, label);
  const add = (): void => {
    const r = git.add(tree, sha);
    if (r.status !== 0) {
      throw new Error(
        `git worktree add fuer ${ref} (${sha}) fehlgeschlagen: ${r.stderr.slice(0, 300)}`,
      );
    }
  };
  if (force) fs.rmSync(tree, { recursive: true, force: true });
  if (!fs.existsSync(tree)) add();
  let head = git.head(tree);
  // Ein leerer oder fehlgeschlagener rev-parse belegt keinen falschen Stand, sondern einen kaputten
  // Baum (abgebrochener Klon, entkoppelte .git-Datei). Der wird abgeräumt und neu angelegt; nur ein
  // tatsächlich abweichender Commit bleibt ein Fehler, den --force auflösen muss.
  if (head.status !== 0 || !head.sha) {
    fs.rmSync(tree, { recursive: true, force: true });
    git.prune();
    add();
    head = git.head(tree);
  }
  if (head.sha !== sha) {
    throw new Error(
      `${label}-Worktree steht auf ${head.sha}, erwartet ${sha}; mit --force neu aufbauen.`,
    );
  }
  return tree;
}
