import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { loadRepo } from "../../extractor/src/repo.js";
import { filesBelowPackage, gitTrackedFiles, retainTrackedSources } from "./tracked-files.js";

test("schließt unversionierte Buildoutputs aus der Symbolquelle aus", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-tracked-files-"));
  try {
    fs.mkdirSync(path.join(root, "packages", "app", "src"), { recursive: true });
    fs.mkdirSync(path.join(root, "packages", "app", "cmd", "dashboard", "kodata"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(root, "packages", "app", "package.json"),
      '{"dependencies":{"react":"18.3.1"}}\n',
    );
    fs.writeFileSync(
      path.join(root, "packages", "app", "src", "index.tsx"),
      "export const App = () => null;\n",
    );
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    fs.writeFileSync(
      path.join(root, "packages", "app", "cmd", "dashboard", "kodata", "index-HASH.js"),
      "export const generatedApp = true;\n",
    );

    const tracked = gitTrackedFiles(root);
    const packageFiles = filesBelowPackage(tracked, "packages/app");
    const model = loadRepo(path.join(root, "packages", "app"));
    retainTrackedSources(model, packageFiles);

    assert.deepEqual([...packageFiles].sort(), ["package.json", "src/index.tsx"]);
    assert.deepEqual(
      model.project
        .getSourceFiles()
        .map((source) => path.relative(model.root, source.getFilePath()).split(path.sep).join("/")),
      ["src/index.tsx"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
