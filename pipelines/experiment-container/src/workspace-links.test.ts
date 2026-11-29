import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { materializeWorkspaceLinks } from "./workspace-links.js";

const roots: string[] = [];

function freshTree(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-links-test-"));
  roots.push(root);
  const tree = path.join(root, "tree");
  fs.mkdirSync(path.join(tree, "packages", "a", "dist"), { recursive: true });
  fs.mkdirSync(path.join(tree, "packages", "a", "node_modules"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(tree, "packages", "b", "node_modules", ".bin"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(tree, "packages", "x"), { recursive: true });
  fs.writeFileSync(path.join(tree, "packages", "a", "package.json"), '{"name":"a"}\n');
  fs.writeFileSync(path.join(tree, "packages", "a", "dist", "index.js"), "export const a = 1;\n");
  fs.writeFileSync(path.join(tree, "packages", "b", "package.json"), '{"name":"b"}\n');
  fs.writeFileSync(path.join(tree, "packages", "x", "cli.js"), "#!/usr/bin/env node\n");
  fs.symlinkSync("../../a", path.join(tree, "packages", "b", "node_modules", "a"));
  fs.symlinkSync("../x/cli.js", path.join(tree, "packages", "b", "node_modules", ".bin", "x"));
  fs.symlinkSync("../../b", path.join(tree, "packages", "a", "node_modules", "b"));
  return tree;
}

afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("materializeWorkspaceLinks", () => {
  it("ersetzt Workspace-Symlinks durch Kopien der gebauten Pakete", () => {
    const tree = freshTree();
    const lines: string[] = [];
    materializeWorkspaceLinks(tree, (line) => lines.push(line.trimEnd()));

    const materialized = path.join(tree, "packages", "b", "node_modules", "a");
    expect(fs.lstatSync(materialized).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(materialized, "dist", "index.js"), "utf8")).toContain(
      "export const a = 1;",
    );
    expect(lines).toContain(
      "Workspace-Paket materialisiert: packages/b/node_modules/a -> packages/a",
    );
  });

  it("laesst .bin-Symlinks unveraendert", () => {
    const tree = freshTree();
    materializeWorkspaceLinks(tree, () => {});
    const binary = path.join(tree, "packages", "b", "node_modules", ".bin", "x");
    expect(fs.lstatSync(binary).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(binary)).toBe("../x/cli.js");
  });

  it("laesst Links aus dem kopierten Paket heraus auf das Original zeigen", () => {
    const tree = freshTree();
    materializeWorkspaceLinks(tree, () => {});

    const outward = path.join(tree, "packages", "b", "node_modules", "a", "node_modules", "b");
    expect(fs.lstatSync(outward).isSymbolicLink()).toBe(true);
    expect(path.resolve(path.dirname(outward), fs.readlinkSync(outward))).toBe(
      path.join(fs.realpathSync(tree), "packages", "b"),
    );
    expect(fs.statSync(outward).isDirectory()).toBe(true);
  });
});
