import * as fs from "node:fs";
import * as path from "node:path";

const MATCHABLE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".vue",
  ".json",
]);

const EXCLUDED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "coverage",
  ".vitest",
]);

/** Code plus statisch importierbare JSON-Ressourcen, relativ zum untersuchten Baum. */
export function matchableFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRECTORIES.has(entry.name) && !entry.name.startsWith(".")) walk(absolute);
      } else if (entry.isFile() && MATCHABLE_EXTENSIONS.has(path.extname(entry.name))) {
        files.push(path.relative(root, absolute));
      }
    }
  };
  walk(root);
  return files;
}
