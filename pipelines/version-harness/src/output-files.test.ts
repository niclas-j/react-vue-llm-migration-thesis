import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  transplantBeforeClosure,
  validateChangedFiles,
  validateExpectedFiles,
  writeFilesTransactionally,
} from "./output-files.js";

test("weist partielle Mehrdatei-Antworten vollständig aus", () => {
  const result = validateExpectedFiles(
    new Map([
      ["src/a.ts", "a"],
      ["test/unerwartet.ts", "x"],
    ]),
    ["src/a.ts", "src/b.ts"],
  );
  assert.deepEqual([...result.accepted], [["src/a.ts", "a"]]);
  assert.deepEqual(result.missing, ["src/b.ts"]);
  assert.deepEqual(result.unexpected, ["test/unerwartet.ts"]);
});

test("akzeptiert eine partielle, aber ausschließlich erlaubte Modellantwort", () => {
  const result = validateChangedFiles(
    new Map([
      ["src/b.ts", "neu-b"],
      ["tests/b.test.ts", "unerlaubt"],
      ["src/a.ts", "neu-a"],
    ]),
    ["src/a.ts", "src/b.ts", "src/c.ts"],
  );
  assert.deepEqual(
    [...result.accepted],
    [
      ["src/b.ts", "neu-b"],
      ["src/a.ts", "neu-a"],
    ],
  );
  assert.deepEqual(result.unexpected, ["tests/b.test.ts"]);
});

test("partielle Modellantwort verlangt keine unveränderten Closure-Dateien", () => {
  const result = validateChangedFiles(new Map([["src/a.ts", "neu-a"]]), ["src/a.ts", "src/b.ts"]);
  assert.deepEqual([...result.accepted], [["src/a.ts", "neu-a"]]);
  assert.deepEqual(result.unexpected, []);
  assert.equal("missing" in result, false);
});

test("leere oder vollständig unerlaubte Modellantwort enthält keine akzeptierte Datei", () => {
  assert.equal(validateChangedFiles(new Map(), ["src/a.ts"]).accepted.size, 0);
  const result = validateChangedFiles(new Map([["../escape.ts", "x"]]), ["src/a.ts"]);
  assert.equal(result.accepted.size, 0);
  assert.deepEqual(result.unexpected, ["../escape.ts"]);
});

test("transplantiert die vollständige Before-Closure über den Gold-Stand", () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), "vh-output-"));
  const before = fs.mkdtempSync(path.join(os.tmpdir(), "vh-before-"));
  try {
    fs.mkdirSync(path.join(tree, "src"), { recursive: true });
    fs.mkdirSync(path.join(before, "legacy"), { recursive: true });
    fs.writeFileSync(path.join(tree, "src/a.ts"), "gold-a");
    fs.writeFileSync(path.join(tree, "src/b.ts"), "gold-b");
    fs.writeFileSync(path.join(tree, "src/new.ts"), "gold-new");
    fs.writeFileSync(path.join(tree, "src/unrelated.ts"), "unrelated");
    fs.writeFileSync(path.join(before, "legacy/a.ts"), "before-a");
    fs.writeFileSync(path.join(before, "legacy/b.ts"), "before-b");

    transplantBeforeClosure(before, tree, [
      { before: "legacy/a.ts", after: "src/a.ts" },
      { before: "legacy/b.ts", after: "src/b.ts" },
      { before: null, after: "src/new.ts" },
    ]);

    assert.equal(fs.readFileSync(path.join(tree, "src/a.ts"), "utf8"), "before-a");
    assert.equal(fs.readFileSync(path.join(tree, "src/b.ts"), "utf8"), "before-b");
    assert.equal(fs.existsSync(path.join(tree, "src/new.ts")), false);
    assert.equal(fs.readFileSync(path.join(tree, "src/unrelated.ts"), "utf8"), "unrelated");
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
    fs.rmSync(before, { recursive: true, force: true });
  }
});

test("transplantiert keine Closure, wenn eine Quelldatei fehlt", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-output-missing-"));
  const before = path.join(root, "before");
  const tree = path.join(root, "tree");
  fs.mkdirSync(before);
  fs.mkdirSync(path.join(tree, "src"), { recursive: true });
  fs.writeFileSync(path.join(tree, "src/a.ts"), "gold-a");
  try {
    assert.throws(
      () => transplantBeforeClosure(before, tree, [{ before: "missing.ts", after: "src/a.ts" }]),
      /Closure-Quelldatei fehlt/,
    );
    assert.equal(fs.readFileSync(path.join(tree, "src/a.ts"), "utf8"), "gold-a");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("lehnt doppelte und unsichere Closure-Pfade vor dem Schreiben ab", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-output-unsafe-"));
  const before = path.join(root, "before");
  const tree = path.join(root, "tree");
  fs.mkdirSync(before);
  fs.mkdirSync(tree);
  fs.writeFileSync(path.join(before, "a.ts"), "before");
  try {
    assert.throws(
      () =>
        transplantBeforeClosure(before, tree, [
          { before: "a.ts", after: "src/a.ts" },
          { before: "a.ts", after: "src/a.ts" },
        ]),
      /Doppelter Closure-Zielpfad/,
    );
    assert.equal(fs.existsSync(path.join(tree, "src/a.ts")), false);
    assert.throws(
      () => transplantBeforeClosure(before, tree, [{ before: "../a.ts", after: "src/a.ts" }]),
      /Unsicherer Closure-Quellpfad/,
    );
    assert.throws(
      () => transplantBeforeClosure(before, tree, [{ before: "a.ts", after: "../a.ts" }]),
      /Unsicherer Closure-Zielpfad/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("folgt keinen Closure-Symlinks aus fremden Repository-Inhalten", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-output-symlink-"));
  const before = path.join(root, "before");
  const tree = path.join(root, "tree");
  const external = path.join(root, "external.ts");
  fs.mkdirSync(before);
  fs.mkdirSync(tree);
  fs.writeFileSync(external, "external");
  fs.symlinkSync(external, path.join(before, "source.ts"));
  try {
    assert.throws(
      () => transplantBeforeClosure(before, tree, [{ before: "source.ts", after: "target.ts" }]),
      /Closure-Quelldatei fehlt/,
    );
    fs.rmSync(path.join(before, "source.ts"));
    fs.writeFileSync(path.join(before, "source.ts"), "source");
    fs.symlinkSync(external, path.join(tree, "target.ts"));
    assert.throws(
      () => transplantBeforeClosure(before, tree, [{ before: "source.ts", after: "target.ts" }]),
      /Closure-Zieldatei ist ein Symlink/,
    );
    assert.equal(fs.readFileSync(external, "utf8"), "external");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("lehnt Pfade außerhalb des Task-Baums ab", () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), "vh-output-"));
  try {
    assert.throws(
      () => writeFilesTransactionally(tree, new Map([["../escape.ts", "x"]])),
      /Unsicherer Zielpfad/,
    );
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
  }
});
