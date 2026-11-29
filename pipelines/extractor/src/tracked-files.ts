import { execFileSync } from "node:child_process";
import * as path from "node:path";
import type { RepoModel } from "./repo.js";

function portable(relative: string): string {
  return relative.split(path.sep).join("/").replace(/^\.\//, "");
}

/** Liefert die im Commit versionierten Dateien relativ zum angegebenen Analysescope. */
export function trackedFilesIfGit(scopeRoot: string): Set<string> | null {
  try {
    const top = execFileSync("git", ["-C", scopeRoot, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const scope = portable(path.relative(top, path.resolve(scopeRoot))).replace(/^\.$/, "");
    const prefix = scope ? `${scope}/` : "";
    const output = execFileSync("git", ["-C", top, "ls-files", "--cached", "-z"], {
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return new Set(
      output
        .toString("utf8")
        .split("\0")
        .filter((file) => file.startsWith(prefix))
        .map((file) => portable(file.slice(prefix.length)))
        .filter(Boolean),
    );
  } catch {
    return null;
  }
}

export function gitTrackedFiles(scopeRoot: string): Set<string> {
  const tracked = trackedFilesIfGit(scopeRoot);
  if (!tracked) throw new Error(`Kein Git-Checkout: ${scopeRoot}`);
  return tracked;
}

export function filesBelowPackage(
  trackedRepoFiles: ReadonlySet<string>,
  packageRoot: string,
): Set<string> {
  const normalizedRoot = portable(packageRoot).replace(/^\.$/, "").replace(/\/$/, "");
  if (!normalizedRoot) return new Set(trackedRepoFiles);
  const prefix = `${normalizedRoot}/`;
  return new Set(
    [...trackedRepoFiles]
      .filter((file) => file.startsWith(prefix))
      .map((file) => file.slice(prefix.length)),
  );
}

/** Entfernt bereits eingelesene, aber nicht versionierte Quellen aus dem ts-morph-Modell. */
export function retainTrackedSources(repo: RepoModel, trackedFiles: ReadonlySet<string>): void {
  repo.resolveCache.clear();
  const tracked = new Set([...trackedFiles].map(portable));
  for (const sourceFile of [...repo.project.getSourceFiles()]) {
    const original = repo.virtualToVue.get(sourceFile.getFilePath()) ?? sourceFile.getFilePath();
    const relative = portable(path.relative(repo.root, original));
    if (!tracked.has(relative)) repo.project.removeSourceFile(sourceFile);
  }
  for (const [vuePath, sourceFile] of [...repo.vueVirtual]) {
    const relative = portable(path.relative(repo.root, vuePath));
    if (tracked.has(relative)) continue;
    repo.vueVirtual.delete(vuePath);
    repo.virtualToVue.delete(sourceFile.getFilePath());
    repo.vueContent.delete(vuePath);
  }
}
