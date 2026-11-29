import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parseCoverage, prefixForRoot } from "./coverage-verify.js";

function reportFile(report: unknown): { file: string; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ma-cov-test-"));
  const file = path.join(root, "coverage-final.json");
  fs.writeFileSync(file, JSON.stringify(report));
  return { file, root };
}

test("parseCoverage berechnet Statement- und Branch-Anteile je Datei", () => {
  const repoRoot = path.resolve("/repo");
  const { file, root } = reportFile({
    [path.join(repoRoot, "src/mit-branches.ts")]: {
      s: { "0": 1, "1": 0, "2": 3, "3": 0 },
      b: { "0": [1, 0], "1": [0, 0, 2, 5] },
    },
    [path.join(repoRoot, "src/ohne-branches.ts")]: {
      s: { "0": 2, "1": 1 },
      b: {},
    },
    [path.join(repoRoot, "src/b-fehlt.ts")]: {
      s: { "0": 0 },
    },
    [path.join(repoRoot, "src/ohne-statements.ts")]: {
      s: {},
      b: { "0": [1, 1] },
    },
  });
  try {
    const coverage = parseCoverage(file, [repoRoot]);
    assert.deepEqual(coverage["src/mit-branches.ts"], {
      statementsPct: 50,
      branchesPct: 50,
    });
    assert.deepEqual(coverage["src/ohne-branches.ts"], {
      statementsPct: 100,
      branchesPct: null,
    });
    assert.deepEqual(coverage["src/b-fehlt.ts"], {
      statementsPct: 0,
      branchesPct: null,
    });
    assert.equal(coverage["src/ohne-statements.ts"], undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("parseCoverage liefert für leeren Report ein leeres Ergebnis", () => {
  const { file, root } = reportFile({});
  try {
    assert.deepEqual(parseCoverage(file, [path.resolve("/repo")]), {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("prefixForRoot setzt den Paketpfad vor die Runner-Argumente", () => {
  assert.deepEqual(prefixForRoot(["src/a.test.ts", "src/b.test.ts"], "packages/hooks"), [
    "packages/hooks/src/a.test.ts",
    "packages/hooks/src/b.test.ts",
  ]);
  assert.deepEqual(prefixForRoot(["src/a.test.ts"], null), ["src/a.test.ts"]);
});
