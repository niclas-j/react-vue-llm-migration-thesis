import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "..");
const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("corpus:refresh", () => {
  test("plant nach erfolgreichem Gesamt-Freeze Ingestion und Checkpoint ein", () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "corpus-refresh-plan-"));
    temporaryRoots.push(dataRoot);
    const migrations = path.join(dataRoot, "decisions", "candidates", "version-migrations");
    for (const slug of ["vue-2-to-3", "react-17-to-18"]) {
      fs.mkdirSync(path.join(migrations, slug), { recursive: true });
      fs.writeFileSync(path.join(migrations, slug, "candidates.json"), "[]\n");
    }
    const result = spawnSync(
      path.join(packageRoot, "node_modules", ".bin", "tsx"),
      [path.join(here, "refresh-corpus.ts"), "--direction=all", "--concurrency=2", "--dry-run"],
      {
        cwd: packageRoot,
        encoding: "utf8",
        env: { ...process.env, MA_DATA_ROOT: dataRoot },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("npm run result-store:ingest-corpus --");
    expect(result.stderr).toContain(`--root=${path.join(migrations, "vue-2-to-3")}`);
    expect(result.stderr).toContain(`--root=${path.join(migrations, "react-17-to-18")}`);
    expect(result.stderr).toContain(`--index=${path.join(migrations, "dataset-index.json")}`);
    expect(result.stderr).toContain("npm run result-store:checkpoint -- --reason=corpus-refresh");
  });
});
