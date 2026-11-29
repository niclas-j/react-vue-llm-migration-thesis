import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import { MigrationResponseError, applyMigrationResponse } from "./migration-response.js";

function fixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-response-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/a.ts"), "const a = 1;\n");
  fs.writeFileSync(path.join(root, "src/b.ts"), "const b = 1;\n");
  return root;
}

test("wendet den bevorzugten SEARCH/REPLACE-Vertrag an", () => {
  const root = fixture();
  try {
    const result = applyMigrationResponse({
      treeDir: root,
      allowedFiles: ["src/a.ts", "src/b.ts"],
      output: `// === EDIT: src/a.ts ===
<<<<<<< SEARCH
const a = 1;
=======
const a = 2;
>>>>>>> REPLACE
`,
    });
    assert.deepEqual(result, {
      mode: "search-replace",
      receivedFiles: ["src/a.ts"],
      unexpected: [],
      angewendeteBloecke: 1,
    });
    assert.equal(fs.readFileSync(path.join(root, "src/a.ts"), "utf8"), "const a = 2;\n");
    assert.equal(fs.readFileSync(path.join(root, "src/b.ts"), "utf8"), "const b = 1;\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("akzeptiert vollständige Dateien als partiellen Fallback", () => {
  const root = fixture();
  try {
    const result = applyMigrationResponse({
      treeDir: root,
      allowedFiles: ["src/a.ts", "src/b.ts"],
      output: `// === FILE: src/b.ts ===
\`\`\`ts
const b = 2;
\`\`\`
`,
    });
    assert.equal(result.mode, "full-file-fallback");
    assert.deepEqual(result.receivedFiles, ["src/b.ts"]);
    assert.equal(fs.readFileSync(path.join(root, "src/a.ts"), "utf8"), "const a = 1;\n");
    assert.equal(fs.readFileSync(path.join(root, "src/b.ts"), "utf8"), "const b = 2;\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ordnet markerlosen Code nur bei genau einer erlaubten Datei zu", () => {
  const root = fixture();
  try {
    const result = applyMigrationResponse({
      treeDir: root,
      allowedFiles: ["src/a.ts"],
      output: "```ts\nconst a = 3;\n```",
    });
    assert.equal(result.mode, "full-file-fallback");
    assert.equal(fs.readFileSync(path.join(root, "src/a.ts"), "utf8"), "const a = 3;\n");
    assert.throws(
      () =>
        applyMigrationResponse({
          treeDir: root,
          allowedFiles: ["src/a.ts", "src/b.ts"],
          output: "```ts\nconst value = 3;\n```",
        }),
      (error: unknown) =>
        error instanceof MigrationResponseError && error.kind === "missing-output",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verweigert unvollständige Patchmarker im Full-File-Fallback", () => {
  const root = fixture();
  try {
    for (const output of [
      ["<<<<<<< SEARCH", "const a = 1;", "=======", "const a = 2;"].join("\n"),
      ["const a = 1;", "=======", "const a = 2;"].join("\n"),
      ["// === EDIT: src/a.ts ===", "const a = 2;"].join("\n"),
    ]) {
      assert.throws(
        () =>
          applyMigrationResponse({
            treeDir: root,
            allowedFiles: ["src/a.ts"],
            output,
          }),
        (error: unknown) =>
          error instanceof MigrationResponseError &&
          error.kind === "invalid-edit" &&
          /unvollständige SEARCH\/REPLACE-Marker/.test(error.message),
      );
      assert.equal(fs.readFileSync(path.join(root, "src/a.ts"), "utf8"), "const a = 1;\n");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("klassifiziert einen nicht anwendbaren Edit als statischen invalid-edit", () => {
  const root = fixture();
  try {
    assert.throws(
      () =>
        applyMigrationResponse({
          treeDir: root,
          allowedFiles: ["src/a.ts"],
          output: `// === EDIT: src/a.ts ===
<<<<<<< SEARCH
const a = 999;
=======
const a = 2;
>>>>>>> REPLACE
`,
        }),
      (error: unknown) =>
        error instanceof MigrationResponseError &&
        error.kind === "invalid-edit" &&
        /nicht gefunden/.test(error.message),
    );
    assert.equal(fs.readFileSync(path.join(root, "src/a.ts"), "utf8"), "const a = 1;\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ignoriert fremde Ziele, solange mindestens eine erlaubte Änderung verbleibt", () => {
  const root = fixture();
  try {
    const result = applyMigrationResponse({
      treeDir: root,
      allowedFiles: ["src/a.ts"],
      output: `// === EDIT: tests/a.test.ts ===
<<<<<<< SEARCH
old
=======
new
>>>>>>> REPLACE

// === EDIT: src/a.ts ===
<<<<<<< SEARCH
const a = 1;
=======
const a = 2;
>>>>>>> REPLACE
`,
    });
    assert.deepEqual(result.unexpected, ["tests/a.test.ts"]);
    assert.deepEqual(result.receivedFiles, ["src/a.ts"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verwirft eine Antwort, die ausschließlich fremde Ziele enthält", () => {
  const root = fixture();
  try {
    assert.throws(
      () =>
        applyMigrationResponse({
          treeDir: root,
          allowedFiles: ["src/a.ts"],
          output: `// === FILE: tests/a.test.ts ===
\`\`\`ts
changed
\`\`\`
`,
        }),
      (error: unknown) =>
        error instanceof MigrationResponseError &&
        error.kind === "missing-output" &&
        error.unexpected[0] === "tests/a.test.ts",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("reicht Fehlerklasse und Stufe eines nicht anwendbaren Edits durch", () => {
  const root = fixture();
  try {
    const fehler = (output: string): MigrationResponseError => {
      try {
        applyMigrationResponse({ treeDir: root, allowedFiles: ["src/a.ts"], output });
      } catch (error) {
        if (error instanceof MigrationResponseError) return error;
        throw error;
      }
      throw new Error("Erwarteter MigrationResponseError blieb aus");
    };

    const verschachtelt = fehler(`// === EDIT: src/a.ts ===
<<<<<<< SEARCH
const a = 1;
=======
<<<<<<< SEARCH
const a = 2;
>>>>>>> REPLACE
`);
    assert.equal(verschachtelt.kind, "invalid-edit");
    assert.deepEqual(verschachtelt.editFehler, {
      klasse: "marker-verschachtelt",
      stage: "parse",
      datei: "src/a.ts",
    });

    const unvollstaendig = fehler("<<<<<<< SEARCH\nconst a = 1;\n");
    assert.deepEqual(unvollstaendig.editFehler, {
      klasse: "marker-unvollstaendig",
      stage: "validate",
    });

    const nichtGefunden = fehler(`// === EDIT: src/a.ts ===
<<<<<<< SEARCH
const z = 9;
=======
const z = 8;
>>>>>>> REPLACE
`);
    assert.deepEqual(nichtGefunden.editFehler, {
      klasse: "search-nicht-gefunden",
      stage: "apply",
      datei: "src/a.ts",
      tolerantHaetteGetroffen: false,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("editMatching=tolerant wendet einen einrückungsfremden Edit an und protokolliert die Stufe", () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, "src/a.ts"), "if (a) {\n    run();\n}\n");
  const output = `// === EDIT: src/a.ts ===
<<<<<<< SEARCH
if (a) {
  run();
}
=======
if (a) {
  walk();
}
>>>>>>> REPLACE
`;
  try {
    assert.throws(
      () => applyMigrationResponse({ treeDir: root, allowedFiles: ["src/a.ts"], output }),
      /nicht gefunden/,
    );
    const result = applyMigrationResponse({
      treeDir: root,
      allowedFiles: ["src/a.ts"],
      output,
      editMatching: "tolerant",
    });
    assert.equal(result.angewendeteBloecke, 1);
    assert.deepEqual(result.matchStufen, [{ datei: "src/a.ts", matchStufe: 2 }]);
    assert.equal(fs.readFileSync(path.join(root, "src/a.ts"), "utf8"), "if (a) {\n  walk();\n}\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a prose-only answer without a code fence is missing output, not file content", () => {
  const root = fixture();
  try {
    assert.throws(
      () =>
        applyMigrationResponse({
          treeDir: root,
          allowedFiles: ["src/a.ts"],
          output: "Für `a.ts` sind keine Änderungen erforderlich, ich gebe keine Änderungen aus.",
        }),
      (error: unknown) =>
        error instanceof MigrationResponseError && error.kind === "missing-output",
    );
    assert.equal(fs.readFileSync(path.join(root, "src/a.ts"), "utf8"), "const a = 1;\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
