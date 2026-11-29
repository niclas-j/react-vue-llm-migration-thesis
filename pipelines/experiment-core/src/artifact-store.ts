import * as fs from "node:fs";
import * as path from "node:path";
import { hashFile, resolveInside } from "./fs.js";

export interface ArtifactSource {
  sourceRoot: string;
  sourcePath: string;
  targetPath: string;
  category: string;
}

export interface ArtifactEntry {
  path: string;
  sourcePath: string;
  category: string;
  sha256: string;
  bytes: number;
}

export interface ArtifactSnapshot {
  manifestPath: string;
  manifestSha256: string;
  files: ArtifactEntry[];
}

export function snapshotArtifacts(options: {
  runDir: string;
  schemaVersion: string;
  sources: ArtifactSource[];
}): ArtifactSnapshot {
  const artifactsDir = path.join(options.runDir, "artifacts");
  const stagingDir = `${artifactsDir}.tmp-${process.pid}`;
  fs.rmSync(stagingDir, { recursive: true, force: true });
  if (fs.existsSync(artifactsDir)) {
    throw new Error(`Artefakt-Snapshot existiert bereits: ${artifactsDir}`);
  }
  fs.mkdirSync(stagingDir, { recursive: true });
  const files: ArtifactEntry[] = [];
  const targetPaths = new Set<string>();
  try {
    for (const source of options.sources) {
      const absoluteSource = resolveInside(source.sourceRoot, source.sourcePath, "Artefaktquelle");
      if (!fs.existsSync(absoluteSource) || !fs.statSync(absoluteSource).isFile()) continue;
      const normalizedTargetPath = source.targetPath.split(path.sep).join("/");
      if (targetPaths.has(normalizedTargetPath)) {
        throw new Error(`Doppeltes Artefaktziel: ${normalizedTargetPath}`);
      }
      targetPaths.add(normalizedTargetPath);
      const target = resolveInside(stagingDir, source.targetPath, "Artefaktziel");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(absoluteSource, target);
      files.push({
        path: normalizedTargetPath,
        sourcePath: source.sourcePath.split(path.sep).join("/"),
        category: source.category,
        sha256: hashFile(target),
        bytes: fs.statSync(target).size,
      });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    const manifestFile = path.join(stagingDir, "manifest.json");
    fs.writeFileSync(
      manifestFile,
      `${JSON.stringify(
        {
          schemaVersion: options.schemaVersion,
          createdAt: new Date().toISOString(),
          files,
        },
        null,
        2,
      )}\n`,
    );
    const manifestSha256 = hashFile(manifestFile);
    fs.renameSync(stagingDir, artifactsDir);
    return { manifestPath: "artifacts/manifest.json", manifestSha256, files };
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

export function removeRunPaths(runDir: string, relativePaths: string[]): void {
  for (const relative of relativePaths) {
    const target = resolveInside(runDir, relative, "Ephemerer Laufpfad");
    fs.rmSync(target, { recursive: true, force: true });
  }
}
