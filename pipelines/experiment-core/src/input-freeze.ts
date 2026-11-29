import * as fs from "node:fs";
import * as path from "node:path";
import { hashFile } from "./fs.js";

export interface FrozenInput {
  path: string;
  sha256: string;
}

export function freezeInputFiles(repoRoot: string, files: string[]): FrozenInput[] {
  return [...new Set(files.map((file) => path.resolve(file)))].sort().map((file) => {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      throw new Error(`Eingabedatei fehlt: ${file}`);
    }
    const relative = path.relative(repoRoot, file);
    return {
      path: relative.startsWith("..") ? file : relative.split(path.sep).join("/"),
      sha256: hashFile(file),
    };
  });
}

export function changedFrozenInputs(repoRoot: string, inputs: FrozenInput[]): FrozenInput[] {
  return inputs.filter((entry) => {
    const file = path.isAbsolute(entry.path) ? entry.path : path.join(repoRoot, entry.path);
    return !fs.existsSync(file) || !fs.statSync(file).isFile() || hashFile(file) !== entry.sha256;
  });
}

export function assertFrozenInputs(repoRoot: string, inputs: FrozenInput[]): void {
  const changed = changedFrozenInputs(repoRoot, inputs);
  if (changed.length) {
    throw new Error(
      `Eingaben weichen vom Plan ab:\n${changed.map((entry) => entry.path).join("\n")}`,
    );
  }
}
