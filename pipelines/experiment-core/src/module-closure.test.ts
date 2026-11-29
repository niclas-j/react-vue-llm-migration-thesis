import { strict as assert } from "node:assert";
import { test } from "vitest";
import { unresolvedRelativeImports } from "./import-rewrite.js";
import {
  moduleClosureHint,
  renderModuleClosureBlock,
  withModuleClosureBlock,
} from "./module-closure.js";
import { renderMigrationPromptTemplate } from "./migration-task.js";

const vorhanden = (files: readonly string[]) => (file: string) => files.includes(file);

test("meldet einen Import auf eine erlaubte, aber nicht gelieferte Ausgabedatei", () => {
  const unresolved = unresolvedRelativeImports(
    'import { Inner } from "./Inner";\n',
    "src/App.tsx",
    {
      exists: vorhanden(["src/App.tsx"]),
      allowedFiles: new Set(["src/App.tsx", "src/Inner.tsx"]),
      target: "react",
    },
  );

  assert.deepEqual(unresolved, [
    { file: "src/App.tsx", specifier: "./Inner", target: "src/Inner.tsx" },
  ]);
  assert.equal(
    moduleClosureHint(unresolved[0]),
    "src/App.tsx: `./Inner` importiert, aber nicht geliefert — Datei `src/Inner.tsx` muss mit " +
      "ausgegeben werden.",
  );
});

test("meldet einen Import, der weder existiert noch ausgebbar ist", () => {
  const unresolved = unresolvedRelativeImports(
    'import { helper } from "../utils/helper";\n',
    "src/App.tsx",
    {
      exists: vorhanden(["src/App.tsx"]),
      allowedFiles: new Set(["src/App.tsx"]),
      target: "react",
    },
  );

  assert.deepEqual(unresolved, [
    { file: "src/App.tsx", specifier: "../utils/helper", target: null },
  ]);
  assert.equal(
    moduleClosureHint(unresolved[0]),
    "src/App.tsx: `../utils/helper` importiert, aber im Workspace nicht vorhanden und nicht " +
      "ausgebbar — Import entfernen oder auf gelieferte Module beschränken.",
  );
});

test("fordert bei erlaubten Hilfsdateien einen eigenen FILE-Block statt des Verbots", () => {
  const unresolved = unresolvedRelativeImports(
    'import { helper } from "../utils/helper";\n',
    "src/App.tsx",
    {
      exists: vorhanden(["src/App.tsx"]),
      allowedFiles: new Set(["src/App.tsx"]),
      target: "react",
    },
  );

  assert.equal(
    moduleClosureHint(unresolved[0], true),
    "src/App.tsx: `../utils/helper` importiert, aber im Workspace nicht vorhanden — Datei als " +
      "Hilfsdatei mit ausgeben (eigener FILE-Block) oder Import entfernen.",
  );
});

test("schweigt zu auflösbaren und zu endungs-normalisierbaren Spezifizierern", () => {
  const options = {
    exists: vorhanden(["src/App.tsx", "src/Inner.tsx", "src/lib/index.ts"]),
    allowedFiles: new Set(["src/App.tsx", "src/Inner.tsx"]),
    target: "react" as const,
  };

  // Löst heute schon auf: extensionslos und über die index-Datei.
  assert.deepEqual(
    unresolvedRelativeImports('import "./Inner";\nimport "./lib";\n', "src/App.tsx", options),
    [],
  );
  // Löst nach der Endungs-Anpassung eindeutig auf (.vue → extensionslos bei Ziel react).
  assert.deepEqual(
    unresolvedRelativeImports('import "./Inner.vue";\n', "src/App.tsx", options),
    [],
  );
});

test("lässt Alias-, Paket- und absolute Importe unberührt und meldet jeden Spezifizierer einmal", () => {
  const unresolved = unresolvedRelativeImports(
    'import "react";\nimport "@/X";\nimport "./Fehlt";\nimport("./Fehlt");\n',
    "src/App.tsx",
    { exists: vorhanden([]), allowedFiles: new Set(), target: "react" },
  );

  assert.deepEqual(
    unresolved.map((entry) => entry.specifier),
    ["./Fehlt"],
  );
});

test("der Feedbackblock ist leer, solange nichts offen ist", () => {
  assert.equal(renderModuleClosureBlock([]), "");
  assert.equal(
    renderModuleClosureBlock(["erste Meldung", "zweite Meldung"]),
    "Nicht auflösbare relative Importe:\n- erste Meldung\n- zweite Meldung",
  );
});

test("ohne offene Importe bleibt die Fehlermeldung der Runde byteidentisch", () => {
  const meldung = "src/App.tsx(1,1): error TS2304: Cannot find name 'x'.";
  assert.equal(withModuleClosureBlock(meldung, []), meldung);
  assert.equal(
    withModuleClosureBlock(meldung, ["eine Meldung"]),
    `${meldung}\n\nNicht auflösbare relative Importe:\n- eine Meldung`,
  );
});

const promptKern =
  "src/App.tsx(3,22): error TS2307: Cannot find module './Hilfe' or its corresponding type declarations.";
const promptFehler = `${"x".repeat(5900 - promptKern.length)}\n${promptKern}`;
const promptHinweis = moduleClosureHint({
  file: "src/App.tsx",
  specifier: "./Hilfe",
  target: "src/Hilfe.tsx",
});

test("Modul-Closure-Block geht verloren, wenn er vor dem Fehlerausschnitt angehängt wird", () => {
  assert.ok(promptFehler.length < 6000);
  const prompt = renderMigrationPromptTemplate("{{ERROR}}", {
    error: withModuleClosureBlock(promptFehler, [promptHinweis]),
  });
  assert.ok(!prompt.includes(promptHinweis));
});

test("Modul-Closure-Block bleibt als Anhang nach dem Fehlerausschnitt vollständig erhalten", () => {
  const prompt = renderMigrationPromptTemplate("{{ERROR}}", {
    error: promptFehler,
    errorAppendix: renderModuleClosureBlock([promptHinweis]),
  });
  assert.ok(prompt.includes("error TS2307"));
  assert.ok(prompt.includes(promptHinweis));
});
