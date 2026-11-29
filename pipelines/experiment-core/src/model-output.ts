import * as fs from "node:fs";
import * as path from "node:path";
import { resolveInside } from "./fs.js";

export interface ValidatedOutputFiles {
  accepted: Map<string, string>;
  missing: string[];
  unexpected: string[];
}

export function validateExpectedFiles(
  parsed: Map<string, string>,
  expectedFiles: string[],
): ValidatedOutputFiles {
  const expected = new Set(expectedFiles);
  const accepted = new Map<string, string>();
  const unexpected: string[] = [];
  for (const [relative, content] of parsed) {
    if (expected.has(relative)) accepted.set(relative, content);
    else unexpected.push(relative);
  }
  return {
    accepted,
    missing: expectedFiles.filter((file) => !accepted.has(file)),
    unexpected: unexpected.sort(),
  };
}

export function writeFilesTransactionally(root: string, files: Map<string, string>): void {
  const staged: Array<{ destination: string; temporary: string; previous: Buffer | null }> = [];
  try {
    for (const [relative, content] of files) {
      const destination = resolveInside(root, relative, "Unsicherer Zielpfad");
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      const temporary = `${destination}.model-tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
      staged.push({
        destination,
        temporary,
        previous: fs.existsSync(destination) ? fs.readFileSync(destination) : null,
      });
      fs.writeFileSync(temporary, content);
    }
    for (const file of staged) fs.renameSync(file.temporary, file.destination);
  } catch (error) {
    for (const file of staged) {
      fs.rmSync(file.temporary, { force: true });
      if (file.previous === null) fs.rmSync(file.destination, { force: true });
      else fs.writeFileSync(file.destination, file.previous);
    }
    throw error;
  } finally {
    for (const file of staged) fs.rmSync(file.temporary, { force: true });
  }
}
