import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyDirectory, linkDirectory, reflinkDirectory } from "./copy-tree.js";

const roots: string[] = [];

function freshRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "copy-tree-test-"));
  roots.push(root);
  return root;
}

function seedTree(root: string): string {
  const source = path.join(root, "source");
  fs.mkdirSync(path.join(source, "nested"), { recursive: true });
  fs.writeFileSync(path.join(source, "top.json"), '{"a":1}\n');
  fs.writeFileSync(path.join(source, "nested", "leaf.txt"), "inhalt\n");
  return source;
}

afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("linkDirectory", () => {
  it("teilt Inodes mit der Quelle", () => {
    const root = freshRoot();
    const source = seedTree(root);
    const target = path.join(root, "target");

    linkDirectory(source, target);

    expect(fs.readFileSync(path.join(target, "nested", "leaf.txt"), "utf8")).toBe("inhalt\n");
    for (const relative of ["top.json", path.join("nested", "leaf.txt")]) {
      expect(fs.statSync(path.join(target, relative)).ino).toBe(
        fs.statSync(path.join(source, relative)).ino,
      );
    }
  });

  it("lehnt ein vorhandenes Ziel ab", () => {
    const root = freshRoot();
    const source = seedTree(root);
    const target = path.join(root, "target");
    fs.mkdirSync(target);

    expect(() => linkDirectory(source, target)).toThrow(/existiert bereits/);
  });
});

describe("copyDirectory", () => {
  it("legt eigene Inodes an", () => {
    const root = freshRoot();
    const source = seedTree(root);
    const target = path.join(root, "target");

    copyDirectory(source, target);

    expect(fs.statSync(path.join(target, "top.json")).ino).not.toBe(
      fs.statSync(path.join(source, "top.json")).ino,
    );
  });
});

describe("reflinkDirectory", () => {
  it("nennt im Fehlerfall die Ausgabe des Kopierprozesses", () => {
    const root = freshRoot();
    let message = "";
    try {
      reflinkDirectory(path.join(root, "fehlt"), path.join(root, "ziel"));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("Verzeichnis konnte nicht materialisiert werden");
    expect(message).toContain("cp:");
    expect(message).toContain(path.join(root, "fehlt"));
    expect(message).not.toMatch(/(undefined|null)\s*$/);
  });
});
