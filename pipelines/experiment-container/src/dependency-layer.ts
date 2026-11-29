import * as fs from "node:fs";
import * as path from "node:path";
import { spawnCollect } from "../../experiment-core/src/index.js";
import { resolveWithin } from "../../version-harness/src/run.js";
import { linkDirectory, spawnFailureText } from "./copy-tree.js";

/**
 * Nur Verzeichnisse werden beschreibbar gemacht: Dateien teilen sich als Hardlinks den Inode mit
 * dem Quell-Layer, ein chmod auf sie würde das geteilte Layer verändern.
 */
async function relaxDirectories(root: string): Promise<void> {
  const relaxed = await spawnCollect(
    "find",
    [root, "-type", "d", "-exec", "chmod", "u+w", "{}", "+"],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  if (relaxed.status !== 0) {
    throw new Error(
      `Dependency-Klon konnte nicht beschreibbar gemacht werden: ${spawnFailureText(relaxed)}`,
    );
  }
}

export async function attachDependencyLayer(
  workspace: string,
  dependencyRoot: string,
  key: string,
): Promise<void> {
  const layer = path.join(dependencyRoot, key, "tree");
  if (!fs.existsSync(layer)) throw new Error(`Dependency-Layer fehlt: ${layer}`);
  const visit = async (directory: string): Promise<void> => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const source = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Dependency-Layer enthält unerwarteten Symlink: ${source}`);
      }
      if (!entry.isDirectory()) continue;
      if (entry.name === "node_modules") {
        const relative = path.relative(layer, source);
        const target = resolveWithin(workspace, relative, "Dependency-Ziel");
        fs.rmSync(target, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(target), { recursive: true });
        // Hardlink-Klon isoliert neue Dateien (Test-Runner-Caches) pro Job; In-place-Schreibzugriffe
        // auf bestehende Dateien blieben geteilt, kommen in node_modules aber nicht vor.
        linkDirectory(source, target);
        await relaxDirectories(target);
      } else {
        await visit(source);
      }
    }
  };
  await visit(layer);
}
