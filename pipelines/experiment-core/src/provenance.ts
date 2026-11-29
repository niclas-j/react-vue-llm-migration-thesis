import { execFileSync } from "node:child_process";

const GIT_STATUS_MAX_BUFFER = 64 * 1024 * 1024;

export interface GitProvenance {
  sha: string;
  dirty: boolean;
  dirtyFiles: string[];
}

export function porcelainPaths(porcelain: string): string[] {
  return porcelain
    .split(/\r?\n/)
    .filter(Boolean)
    .flatMap((line) => {
      const value = line.slice(3);
      const rename = value.indexOf(" -> ");
      return rename >= 0 ? [value.slice(0, rename), value.slice(rename + 4)] : [value];
    });
}

export function relevantDirtyPaths(porcelain: string, prefixes: readonly string[]): string[] {
  return porcelainPaths(porcelain).filter((file) =>
    prefixes.some((prefix) => file.startsWith(prefix)),
  );
}

export function resolveGitProvenance(repoRoot: string, prefixes: readonly string[]): GitProvenance {
  const injectedSha = process.env.HARNESS_GIT_SHA?.trim();
  if (injectedSha) {
    if (!/^[a-f0-9]{40}$/.test(injectedSha)) {
      throw new Error("HARNESS_GIT_SHA muss eine vollständige kleingeschriebene Commit-SHA sein");
    }
    const injectedDirty = process.env.HARNESS_SOURCE_DIRTY?.trim();
    if (injectedDirty !== "true" && injectedDirty !== "false") {
      throw new Error(
        "HARNESS_SOURCE_DIRTY muss im unveränderlichen Container explizit true oder false sein",
      );
    }
    return {
      sha: injectedSha,
      dirty: injectedDirty === "true",
      dirtyFiles: injectedDirty === "true" ? ["<container-build-context>"] : [],
    };
  }
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  const status = execFileSync("git", ["status", "--porcelain"], {
    cwd: repoRoot,
    encoding: "utf8",
    // Promotierte Laufartefakte können einen großen Arbeitsindex erzeugen; Nodes 1-MiB-Default
    // darf die Provenienzprüfung nicht als ENOBUFS-Infrastrukturfehler abbrechen lassen.
    maxBuffer: GIT_STATUS_MAX_BUFFER,
  });
  const dirtyFiles = relevantDirtyPaths(status, prefixes);
  return { sha, dirty: dirtyFiles.length > 0, dirtyFiles };
}
