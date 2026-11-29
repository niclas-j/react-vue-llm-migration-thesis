import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { discoverFiles } from "./discovery";

describe("discoverFiles", () => {
  it("keeps node_modules files inside an artifact snapshot and skips them elsewhere", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "discovery-"));
    const write = (relative: string): void => {
      const absolute = path.join(root, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, "x");
    };
    write("runs/a/artifacts/manifest.json");
    write("runs/a/artifacts/code/result/node_modules/dep/style.scss");
    write("runs/a/work/node_modules/dep/index.js");
    write("runs/a/run-result.json");

    const found = discoverFiles([{ origin: "t", root, logicalPrefix: "", mode: "tree" }]).map(
      (file) => file.sourcePath,
    );

    expect(found).toContain("runs/a/artifacts/code/result/node_modules/dep/style.scss");
    expect(found).not.toContain("runs/a/work/node_modules/dep/index.js");
    fs.rmSync(root, { recursive: true, force: true });
  });
});
