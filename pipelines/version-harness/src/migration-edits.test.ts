import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  MigrationEditError,
  applySearchReplaceEdits,
  applySearchReplaceEditsReported,
  editFehlerProtokoll,
  ergaenzeFolgekopfzeilen,
  parseSearchReplaceEdits,
  stripEditFences,
  trenneEingebetteteEditKoepfe,
  ungeparsteSearchMarker,
  validateSearchReplaceEdits,
} from "./migration-edits.js";

test("parst mehrere kompakte Edits über mehrere Dateien in Reihenfolge", () => {
  const edits = parseSearchReplaceEdits(`// === EDIT: src/a.ts ===
<<<<<<< SEARCH
import old from "old";
=======
import modern from "modern";
>>>>>>> REPLACE

// === EDIT: src/b.ts ===
<<<<<<< SEARCH
const value = 1;
=======
const value = 2;
>>>>>>> REPLACE

// === EDIT: src/a.ts ===
<<<<<<< SEARCH
old();
=======
modern();
>>>>>>> REPLACE
`);
  assert.deepEqual(edits, [
    {
      path: "src/a.ts",
      search: 'import old from "old";',
      replacement: 'import modern from "modern";',
    },
    {
      path: "src/b.ts",
      search: "const value = 1;",
      replacement: "const value = 2;",
    },
    { path: "src/a.ts", search: "old();", replacement: "modern();" },
  ]);
});

test("parst Löschung und Einfügung mehrzeiliger Inhalte", () => {
  const [edit] = parseSearchReplaceEdits(`// === EDIT: src/a.ts ===
<<<<<<< SEARCH
old line 1
old line 2
=======
new line
>>>>>>> REPLACE
`);
  assert.equal(edit.search, "old line 1\nold line 2");
  assert.equal(edit.replacement, "new line");

  const [deletion] = parseSearchReplaceEdits(`// === EDIT: src/a.ts ===
<<<<<<< SEARCH
remove me
=======

>>>>>>> REPLACE
`);
  assert.equal(deletion.search, "remove me");
  assert.equal(deletion.replacement, "");
});

test("parst Löschungen ohne Leerzeile im REPLACE-Teil, auch vor weiteren Blöcken", () => {
  const edits = parseSearchReplaceEdits(`// === EDIT: src/a.vue ===
<<<<<<< SEARCH
import gone from "gone";
=======
>>>>>>> REPLACE

// === EDIT: src/a.vue ===
<<<<<<< SEARCH
<Old />
=======
<New />
>>>>>>> REPLACE
`);
  assert.deepEqual(edits, [
    { path: "src/a.vue", search: 'import gone from "gone";', replacement: "" },
    { path: "src/a.vue", search: "<Old />", replacement: "<New />" },
  ]);
});

test("filtert Edits strikt auf die eingefrorene Closure", () => {
  const result = validateSearchReplaceEdits(
    [
      { path: "src/a.ts", search: "a", replacement: "A" },
      { path: "tests/a.test.ts", search: "x", replacement: "X" },
      { path: "../escape.ts", search: "x", replacement: "X" },
    ],
    ["src/a.ts", "src/b.ts"],
  );
  assert.deepEqual(result.accepted, [{ path: "src/a.ts", search: "a", replacement: "A" }]);
  assert.deepEqual(result.unexpected, ["../escape.ts", "tests/a.test.ts"]);
});

test("wendet mehrere Edits derselben Datei sequenziell an", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-edits-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/a.ts"), "const a = 1;\nconst b = a;\n");
  try {
    const changed = applySearchReplaceEdits(root, [
      { path: "src/a.ts", search: "const a = 1;", replacement: "const a = 2;" },
      { path: "src/a.ts", search: "const b = a;", replacement: "const b = a + 1;" },
    ]);
    assert.deepEqual(changed, ["src/a.ts"]);
    assert.equal(
      fs.readFileSync(path.join(root, "src/a.ts"), "utf8"),
      "const a = 2;\nconst b = a + 1;\n",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("takes the REPLACE text literally, including $ replacement patterns", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-edits-dollar-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/a.ts"), "before\nconst price = a;\nafter\n");
  const replacement = "const price = `$${a}$`; // $$ $& $` $' $1";
  try {
    applySearchReplaceEdits(root, [{ path: "src/a.ts", search: "const price = a;", replacement }]);
    assert.equal(
      fs.readFileSync(path.join(root, "src/a.ts"), "utf8"),
      `before\n${replacement}\nafter\n`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("wendet mehrere Dateien gemeinsam an", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-edits-files-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/a.ts"), "old-a");
  fs.writeFileSync(path.join(root, "src/b.ts"), "old-b");
  try {
    assert.deepEqual(
      applySearchReplaceEdits(root, [
        { path: "src/a.ts", search: "old-a", replacement: "new-a" },
        { path: "src/b.ts", search: "old-b", replacement: "new-b" },
      ]),
      ["src/a.ts", "src/b.ts"],
    );
    assert.equal(fs.readFileSync(path.join(root, "src/a.ts"), "utf8"), "new-a");
    assert.equal(fs.readFileSync(path.join(root, "src/b.ts"), "utf8"), "new-b");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("wendet LF-Modell-Edits auf CRLF-Dateien an und erhält deren Zeilenenden", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-edits-crlf-"));
  fs.writeFileSync(path.join(root, "a.ts"), "const a = 1;\r\nconst b = a;\r\n");
  try {
    assert.deepEqual(
      applySearchReplaceEdits(root, [
        {
          path: "a.ts",
          search: "const a = 1;\nconst b = a;",
          replacement: "const a = 2;\nconst b = a + 1;",
        },
      ]),
      ["a.ts"],
    );
    assert.equal(
      fs.readFileSync(path.join(root, "a.ts"), "utf8"),
      "const a = 2;\r\nconst b = a + 1;\r\n",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("behält den ursprünglichen CRLF-Stil über sequenzielle Edits ohne Zwischen-Newline", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-edits-crlf-sequential-"));
  fs.writeFileSync(path.join(root, "a.ts"), "alpha\r\nbeta\r\n");
  try {
    applySearchReplaceEdits(root, [
      { path: "a.ts", search: "alpha\nbeta\n", replacement: "single-line" },
      { path: "a.ts", search: "single-line", replacement: "first\nsecond\n" },
    ]);
    assert.equal(fs.readFileSync(path.join(root, "a.ts"), "utf8"), "first\r\nsecond\r\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verweigert fehlende, leere, wirkungslose und mehrdeutige SEARCH-Blöcke", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-edits-invalid-"));
  fs.writeFileSync(path.join(root, "a.ts"), "same same");
  try {
    const attempt = (search: string, replacement: string) =>
      applySearchReplaceEdits(root, [{ path: "a.ts", search, replacement }]);
    assert.throws(() => attempt("", "x"), /Leerer SEARCH-Block/);
    assert.throws(() => attempt("same", "same"), /Nur wirkungslose/);
    assert.throws(() => attempt("missing", "x"), /nicht gefunden/);
    assert.throws(() => attempt("same", "x"), /nicht eindeutig \(2 Treffer\)/);
    assert.throws(
      () => applySearchReplaceEdits(root, [{ path: "missing.ts", search: "x", replacement: "y" }]),
      /Edit-Zieldatei fehlt/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("überspringt wirkungslose Edits und wendet die übrigen an", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-edits-noop-"));
  fs.writeFileSync(path.join(root, "a.ts"), "const a = 1;\nconst b = a;\n");
  fs.writeFileSync(path.join(root, "b.ts"), "old-b");
  try {
    assert.deepEqual(
      applySearchReplaceEdits(root, [
        { path: "a.ts", search: "const a = 1;", replacement: "const a = 1;" },
        { path: "a.ts", search: "const b = a;", replacement: "const b = a + 1;" },
        { path: "b.ts", search: "old-b", replacement: "old-b" },
      ]),
      ["a.ts"],
    );
    assert.equal(
      fs.readFileSync(path.join(root, "a.ts"), "utf8"),
      "const a = 1;\nconst b = a + 1;\n",
    );
    assert.equal(fs.readFileSync(path.join(root, "b.ts"), "utf8"), "old-b");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("schreibt bei einem später ungültigen Edit keine der Dateien", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-edits-atomic-"));
  fs.writeFileSync(path.join(root, "a.ts"), "old-a");
  fs.writeFileSync(path.join(root, "b.ts"), "old-b");
  try {
    assert.throws(
      () =>
        applySearchReplaceEdits(root, [
          { path: "a.ts", search: "old-a", replacement: "new-a" },
          { path: "b.ts", search: "missing", replacement: "new-b" },
        ]),
      MigrationEditError,
    );
    assert.equal(fs.readFileSync(path.join(root, "a.ts"), "utf8"), "old-a");
    assert.equal(fs.readFileSync(path.join(root, "b.ts"), "utf8"), "old-b");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("folgt keinem Edit-Zielsymlink", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-edits-symlink-"));
  const external = path.join(root, "external.ts");
  fs.writeFileSync(external, "external");
  fs.symlinkSync(external, path.join(root, "target.ts"));
  try {
    assert.throws(
      () =>
        applySearchReplaceEdits(root, [
          { path: "target.ts", search: "external", replacement: "changed" },
        ]),
      /Edit-Zieldatei fehlt/,
    );
    assert.equal(fs.readFileSync(external, "utf8"), "external");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("weist verschachtelte Edit-Marker im REPLACE-Teil ab", () => {
  const output = `// === EDIT: src/a.ts ===
<<<<<<< SEARCH
const value = 1;
=======
const value = 2;
// === EDIT: src/b.ts ===
<<<<<<< SEARCH
const other = 3;
=======
const other = 4;
>>>>>>> REPLACE
>>>>>>> REPLACE
`;
  assert.throws(
    () => parseSearchReplaceEdits(output),
    (error: unknown) => {
      assert.ok(error instanceof MigrationEditError);
      assert.match(error.message, /Verschachtelte Edit-Marker in src\/a\.ts/);
      return true;
    },
  );
});

test("weist verschachtelte Edit-Marker im SEARCH-Teil ab", () => {
  const output = `// === EDIT: src/a.ts ===
<<<<<<< SEARCH
<<<<<<< SEARCH
const value = 1;
=======
const value = 2;
>>>>>>> REPLACE
`;
  assert.throws(() => parseSearchReplaceEdits(output), MigrationEditError);
});

function fehlerKlasse(aufruf: () => unknown): string {
  try {
    aufruf();
  } catch (error) {
    if (error instanceof MigrationEditError) return error.klasse;
    throw error;
  }
  throw new Error("Erwarteter MigrationEditError blieb aus");
}

test("ordnet jedem Fehlerpfad genau eine Fehlerklasse zu", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-edits-klassen-"));
  fs.writeFileSync(path.join(root, "a.ts"), "same same");
  try {
    const attempt = (search: string, replacement: string) => () =>
      applySearchReplaceEdits(root, [{ path: "a.ts", search, replacement }]);
    assert.equal(
      fehlerKlasse(() => applySearchReplaceEdits(root, [])),
      "kein-edit",
    );
    assert.equal(fehlerKlasse(attempt("", "x")), "search-leer");
    assert.equal(fehlerKlasse(attempt("same", "same")), "search-wirkungslos");
    assert.equal(fehlerKlasse(attempt("missing", "x")), "search-nicht-gefunden");
    assert.equal(fehlerKlasse(attempt("same", "x")), "search-mehrdeutig");
    assert.equal(
      fehlerKlasse(() =>
        applySearchReplaceEdits(root, [{ path: "missing.ts", search: "x", replacement: "y" }]),
      ),
      "datei-fehlt",
    );
    assert.equal(
      fehlerKlasse(() =>
        parseSearchReplaceEdits(`// === EDIT: a.ts ===
<<<<<<< SEARCH
alt
=======
<<<<<<< SEARCH
neu
>>>>>>> REPLACE
`),
      ),
      "marker-verschachtelt",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("meldet bei exakter Suche diagnostisch, ob eine tolerante Suche getroffen hätte", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-edits-diagnose-"));
  fs.writeFileSync(path.join(root, "a.ts"), "if (a) {\n    run();\n}\n");
  const befund = (search: string): boolean => {
    try {
      applySearchReplaceEdits(root, [{ path: "a.ts", search, replacement: "x" }]);
    } catch (error) {
      if (error instanceof MigrationEditError) {
        assert.equal(error.klasse, "search-nicht-gefunden");
        assert.equal(error.details.datei, "a.ts");
        return error.details.tolerantHaetteGetroffen!;
      }
    }
    throw new Error("Erwarteter MigrationEditError blieb aus");
  };
  try {
    assert.equal(befund("if (a) {\n  run();\n}"), true);
    assert.equal(befund("if (b) {\n  jump();\n}"), false);
    // Diagnose bleibt folgenlos: die Datei ist unverändert.
    assert.equal(fs.readFileSync(path.join(root, "a.ts"), "utf8"), "if (a) {\n    run();\n}\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tolerant: Stufe 1 trimmt rechts, Stufe 2 übernimmt die Einrückung des Fundorts", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-edits-tolerant-"));
  fs.writeFileSync(path.join(root, "rechts.ts"), "const a = 1;\nconst b = 2;\n");
  fs.writeFileSync(path.join(root, "indent.ts"), "    if (a) {\n      run();\n    }\n");
  try {
    const rechts = applySearchReplaceEditsReported(
      root,
      [
        {
          path: "rechts.ts",
          search: "const a = 1;   \nconst b = 2;",
          replacement: "const a = 9;\nconst b = 2;",
        },
      ],
      { editMatching: "tolerant" },
    );
    assert.deepEqual(rechts.matchStufen, [{ datei: "rechts.ts", matchStufe: 1 }]);
    assert.equal(rechts.angewendeteBloecke, 1);
    assert.equal(
      fs.readFileSync(path.join(root, "rechts.ts"), "utf8"),
      "const a = 9;\nconst b = 2;\n",
    );

    const indent = applySearchReplaceEditsReported(
      root,
      [
        {
          path: "indent.ts",
          search: "if (a) {\n  run();\n}",
          replacement: "if (a) {\n  walk();\n}",
        },
      ],
      { editMatching: "tolerant" },
    );
    assert.deepEqual(indent.matchStufen, [{ datei: "indent.ts", matchStufe: 2 }]);
    assert.equal(
      fs.readFileSync(path.join(root, "indent.ts"), "utf8"),
      "    if (a) {\n      walk();\n    }\n",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tolerant: exakter Treffer bleibt Stufe 0, Mehrdeutigkeit eskaliert nicht weiter", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-edits-tolerant-stufe0-"));
  fs.writeFileSync(path.join(root, "a.ts"), "const a = 1;\n");
  fs.writeFileSync(path.join(root, "b.ts"), "  x();\nx();\n");
  try {
    const exakt = applySearchReplaceEditsReported(
      root,
      [{ path: "a.ts", search: "const a = 1;", replacement: "const a = 2;" }],
      { editMatching: "tolerant" },
    );
    assert.deepEqual(exakt.matchStufen, [{ datei: "a.ts", matchStufe: 0 }]);
    assert.equal(
      fehlerKlasse(() =>
        applySearchReplaceEditsReported(
          root,
          [{ path: "b.ts", search: "x();", replacement: "y();" }],
          { editMatching: "tolerant" },
        ),
      ),
      "search-mehrdeutig",
    );
    assert.equal(fs.readFileSync(path.join(root, "b.ts"), "utf8"), "  x();\nx();\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const FENCE = "```";

function gefencteAntwort(sprache = ""): string {
  return `// === EDIT: src/components/PickerHeader.vue ===
${FENCE}${sprache}
<<<<<<< SEARCH
    leftButton() {
      return [this.isRtl ? 'next' : 'prev']
    },
=======
    leftButton() {
      return this.isRtl ? 'next' : 'prev'
    },
>>>>>>> REPLACE
${FENCE}

// === EDIT: src/components/PickerHeader.vue ===
${FENCE}${sprache}
<<<<<<< SEARCH
    rightButton() {
      return [this.isRtl ? 'prev' : 'next']
    },
=======
    rightButton() {
      return this.isRtl ? 'prev' : 'next'
    },
>>>>>>> REPLACE
${FENCE}
`;
}

const GEFENCTE_EDITS = [
  {
    path: "src/components/PickerHeader.vue",
    search: "    leftButton() {\n      return [this.isRtl ? 'next' : 'prev']\n    },",
    replacement: "    leftButton() {\n      return this.isRtl ? 'next' : 'prev'\n    },",
  },
  {
    path: "src/components/PickerHeader.vue",
    search: "    rightButton() {\n      return [this.isRtl ? 'prev' : 'next']\n    },",
    replacement: "    rightButton() {\n      return this.isRtl ? 'prev' : 'next'\n    },",
  },
];

test("liest Editblöcke, die das Modell in Markdown-Fences gehüllt hat", () => {
  const { text, entfernt } = stripEditFences(gefencteAntwort());
  assert.equal(entfernt, 4);
  assert(!text.includes(FENCE));
  assert.deepEqual(parseSearchReplaceEdits(gefencteAntwort()), GEFENCTE_EDITS);
});

test("liest gefencte Editblöcke auch mit Sprachkennung", () => {
  assert.equal(stripEditFences(gefencteAntwort("vue")).entfernt, 4);
  assert.deepEqual(parseSearchReplaceEdits(gefencteAntwort("vue")), GEFENCTE_EDITS);
  assert.deepEqual(parseSearchReplaceEdits(gefencteAntwort("js")), GEFENCTE_EDITS);
});

test("liest gefencte Editblöcke mit CRLF-Zeilenenden", () => {
  const crlf = gefencteAntwort("vue").replace(/\n/g, "\r\n");
  const { text, entfernt } = stripEditFences(crlf);
  assert.equal(entfernt, 4);
  assert(!text.includes(FENCE));
  assert(text.includes("\r\n"));
  assert.deepEqual(
    parseSearchReplaceEdits(crlf).map((edit) => ({
      ...edit,
      search: edit.search.replace(/\r\n/g, "\n"),
      replacement: edit.replacement.replace(/\r\n/g, "\n"),
    })),
    GEFENCTE_EDITS,
  );
});

test("lässt Fences innerhalb eines SEARCH/REPLACE-Blocks unangetastet", () => {
  const antwort = `// === EDIT: README.md ===
<<<<<<< SEARCH
Beispiel:

${FENCE}js
const alt = 1;
${FENCE}
=======
Beispiel:

${FENCE}js
const neu = 2;
${FENCE}
>>>>>>> REPLACE
`;
  const { text, entfernt } = stripEditFences(antwort);
  assert.equal(entfernt, 0);
  assert.equal(text, antwort);
  const [edit] = parseSearchReplaceEdits(antwort);
  assert.equal(edit.path, "README.md");
  assert.equal(edit.search, `Beispiel:\n\n${FENCE}js\nconst alt = 1;\n${FENCE}`);
  assert.equal(edit.replacement, `Beispiel:\n\n${FENCE}js\nconst neu = 2;\n${FENCE}`);
});

test("lässt fencefreie Antworten byteidentisch", () => {
  const antwort = `// === EDIT: src/a.ts ===
<<<<<<< SEARCH
const value = 1;
=======
const value = 2;
>>>>>>> REPLACE
`;
  assert.deepEqual(stripEditFences(antwort), { text: antwort, entfernt: 0 });
});

test("liest Editblöcke in Fences aus vier Backticks", () => {
  const antwort = gefencteAntwort("ts").replaceAll(FENCE, "````");
  assert.equal(stripEditFences(antwort).entfernt, 4);
  assert.deepEqual(parseSearchReplaceEdits(antwort), GEFENCTE_EDITS);
});

test("ergänzt die Kopfzeile für Folgeblöcke derselben Datei", () => {
  const antwort = `// === EDIT: src/a.ts ===
\`\`\`\`
<<<<<<< SEARCH
const a = 1;
=======
const a = 2;
>>>>>>> REPLACE

<<<<<<< SEARCH
const b = 1;
=======
const b = 2;
>>>>>>> REPLACE
\`\`\`\`

// === EDIT: src/b.ts ===
<<<<<<< SEARCH
const c = 1;
=======
const c = 2;
>>>>>>> REPLACE
`;
  assert.deepEqual(parseSearchReplaceEdits(antwort), [
    { path: "src/a.ts", search: "const a = 1;", replacement: "const a = 2;" },
    { path: "src/a.ts", search: "const b = 1;", replacement: "const b = 2;" },
    { path: "src/b.ts", search: "const c = 1;", replacement: "const c = 2;" },
  ]);
});

test("lässt Antworten mit vollständigen Kopfzeilen bei der Kopfzeilenergänzung unverändert", () => {
  const antwort = gefencteAntwort();
  assert.deepEqual(ergaenzeFolgekopfzeilen(antwort), { text: antwort, ergaenzt: 0 });
});

test("ergänzt ohne vorangehende Kopfzeile nichts", () => {
  const antwort = `<<<<<<< SEARCH
a
=======
b
>>>>>>> REPLACE
<<<<<<< SEARCH
c
=======
d
>>>>>>> REPLACE
`;
  assert.deepEqual(ergaenzeFolgekopfzeilen(antwort), { text: antwort, ergaenzt: 0 });
});

test("trennt eine EDIT-Kopfzeile hinter Fließtext ab, damit der Block geparst wird", () => {
  const antwort = `Erst die Typen, dann der object check.// === EDIT: src/composables/breakpoint.ts ===
<<<<<<< SEARCH
const a = 1;
=======
const a = 2;
>>>>>>> REPLACE
`;
  assert.deepEqual(parseSearchReplaceEdits(antwort), []);
  const { text, getrennt } = trenneEingebetteteEditKoepfe(antwort);
  assert.equal(getrennt, 1);
  assert.ok(text.startsWith("Erst die Typen, dann der object check.\n// === EDIT:"));
  assert.deepEqual(parseSearchReplaceEdits(text), [
    { path: "src/composables/breakpoint.ts", search: "const a = 1;", replacement: "const a = 2;" },
  ]);
});

test("trennt eingebettete Kopfzeilen auch vor einer Fence und lässt Codezeilen ohne Folgeblock stehen", () => {
  const mitFence =
    "Text.// === EDIT: a.ts ===\n```ts\n<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE\n```\n";
  assert.equal(trenneEingebetteteEditKoepfe(mitFence).getrennt, 1);
  const code = "const s = '// === EDIT: a.ts ===';\nconst t = 1;\n";
  assert.deepEqual(trenneEingebetteteEditKoepfe(code), { text: code, getrennt: 0 });
  const amZeilenanfang = gefencteAntwort();
  assert.deepEqual(trenneEingebetteteEditKoepfe(amZeilenanfang), {
    text: amZeilenanfang,
    getrennt: 0,
  });
});

test("nennt SEARCH-Marker ohne geparsten Block mit der Zeile davor", () => {
  const antwort = `// === EDIT: a.ts ===
<<<<<<< SEARCH
a
=======
b
>>>>>>> REPLACE

Und jetzt die zweite Datei: // === EDIT b.ts ===
<<<<<<< SEARCH
c
=======
d
>>>>>>> REPLACE
`;
  assert.equal(parseSearchReplaceEdits(antwort).length, 1);
  assert.deepEqual(ungeparsteSearchMarker(antwort), [
    "Und jetzt die zweite Datei: // === EDIT b.ts ===",
  ]);
  assert.deepEqual(ungeparsteSearchMarker(gefencteAntwort()), []);
});

test("edit errors carry the failing SEARCH text for the feedback, the protocol omits it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-edits-feedback-"));
  fs.writeFileSync(path.join(root, "a.ts"), "same same");
  const failure = (search: string, replacement: string): MigrationEditError => {
    try {
      applySearchReplaceEditsReported(root, [{ path: "a.ts", search, replacement }], {
        editMatching: "tolerant",
      });
    } catch (error) {
      if (error instanceof MigrationEditError) return error;
      throw error;
    }
    throw new Error("expected MigrationEditError");
  };
  try {
    const missing = failure("missing\ntext", "x");
    assert.equal(missing.klasse, "search-nicht-gefunden");
    assert.equal(missing.details.searchText, "missing\ntext");
    assert.deepEqual(editFehlerProtokoll(missing, "apply"), {
      klasse: "search-nicht-gefunden",
      stage: "apply",
      datei: "a.ts",
      tolerantHaetteGetroffen: false,
    });

    const ambiguous = failure("same", "x");
    assert.equal(ambiguous.klasse, "search-mehrdeutig");
    assert.equal(ambiguous.details.searchText, "same");
    assert.equal(ambiguous.details.matchCount, 2);
    assert.deepEqual(editFehlerProtokoll(ambiguous, "apply"), {
      klasse: "search-mehrdeutig",
      stage: "apply",
      datei: "a.ts",
    });

    const ineffective = failure("same", "same");
    assert.equal(ineffective.klasse, "search-wirkungslos");
    assert.deepEqual(ineffective.details.files, ["a.ts"]);
    assert.deepEqual(editFehlerProtokoll(ineffective, "apply"), {
      klasse: "search-wirkungslos",
      stage: "apply",
    });
    assert.equal(fs.readFileSync(path.join(root, "a.ts"), "utf8"), "same same");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
