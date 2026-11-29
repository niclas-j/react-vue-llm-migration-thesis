import * as fs from "node:fs";
import * as path from "node:path";
import type { BundleProvenance } from "./normalize";

export interface ImportRoot {
  origin: string;
  root: string;
  logicalPrefix: string;
  mode: "tree" | "work-runs" | "file";
  /** Nur für Result-Bundles v3: Herkunft des Containerlaufs für die Run-Zeilen. */
  provenance?: BundleProvenance;
}

export interface DiscoveredFile {
  origin: string;
  root: ImportRoot;
  absolutePath: string;
  sourcePath: string;
  logicalPath: string;
}

const EXCLUDED_DIRECTORIES = new Set(["node_modules", "grafana-data", "prometheus-data", ".git"]);

function isExcludedDirectory(name: string): boolean {
  return EXCLUDED_DIRECTORIES.has(name) || name.startsWith(".cache-") || name.includes(".tmp-");
}

/**
 * Ein Artefakt-Snapshot enthält nur vom Modell geschriebene Dateien; das Manifest listet sie alle,
 * auch solche unter `node_modules`, und der Import prüft jede gegen den Objektspeicher.
 */
function isArtifactSnapshot(directory: string): boolean {
  return (
    path.basename(directory) === "artifacts" && fs.existsSync(path.join(directory, "manifest.json"))
  );
}

function walk(root: string, onFile: (absolute: string) => void): void {
  if (!fs.existsSync(root)) return;
  const visit = (directory: string, insideSnapshot: boolean): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (insideSnapshot || !isExcludedDirectory(entry.name)) {
          visit(absolute, insideSnapshot || isArtifactSnapshot(absolute));
        }
      } else if (entry.isFile()) {
        onFile(absolute);
      }
    }
  };
  visit(root, false);
}

function discoverWorkRuns(root: ImportRoot): string[] {
  const runDirectories = new Set<string>();
  walk(root.root, (absolute) => {
    if (path.basename(absolute) !== "run-result.json") return;
    const segments = absolute.split(path.sep);
    if (segments.includes("runs")) runDirectories.add(path.dirname(absolute));
  });
  const files = new Set<string>();
  for (const directory of runDirectories) walk(directory, (absolute) => files.add(absolute));
  return [...files];
}

export function discoverFiles(roots: ImportRoot[]): DiscoveredFile[] {
  const output: DiscoveredFile[] = [];
  for (const root of roots) {
    if (!fs.existsSync(root.root)) continue;
    const files: string[] = [];
    if (root.mode === "file") files.push(root.root);
    else if (root.mode === "work-runs") files.push(...discoverWorkRuns(root));
    else walk(root.root, (absolute) => files.push(absolute));
    for (const absolutePath of files) {
      const sourcePath =
        root.mode === "file" ? path.basename(absolutePath) : path.relative(root.root, absolutePath);
      output.push({
        origin: root.origin,
        root,
        absolutePath,
        sourcePath,
        logicalPath: path.join(root.logicalPrefix, sourcePath),
      });
    }
  }
  return output.sort(
    (left, right) =>
      left.origin.localeCompare(right.origin) || left.sourcePath.localeCompare(right.sourcePath),
  );
}

export function defaultImportRoots(repoRoot: string, dataRoot: string): ImportRoot[] {
  const roots: ImportRoot[] = [
    {
      origin: "repository-runs",
      root: path.join(repoRoot, "runs"),
      logicalPrefix: "runs",
      mode: "tree",
    },
    {
      origin: "external-runs",
      root: path.join(dataRoot, "runs"),
      logicalPrefix: "runs",
      mode: "tree",
    },
    {
      origin: "version-work-runs",
      root: path.join(repoRoot, "pipelines", "version-harness", "work"),
      logicalPrefix: "version-work",
      mode: "work-runs",
    },
    {
      origin: "repository-candidates",
      root: path.join(repoRoot, "decisions", "candidates"),
      logicalPrefix: "candidates",
      mode: "tree",
    },
    {
      origin: "external-candidates",
      root: path.join(dataRoot, "decisions", "candidates"),
      logicalPrefix: "candidates",
      mode: "tree",
    },
  ];
  return roots.filter((root) => fs.existsSync(root.root));
}
