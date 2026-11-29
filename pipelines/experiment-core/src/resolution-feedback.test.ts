import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderMigrationPromptTemplate } from "./migration-task.js";
import {
  renderResolutionBlock,
  resolutionHints,
  unresolvedReferences,
  withResolutionBlock,
} from "./resolution-feedback.js";

const verzeichnisse: string[] = [];

function workspaceMit(dateien: string[]): string {
  const wurzel = fs.mkdtempSync(path.join(os.tmpdir(), "resolution-"));
  verzeichnisse.push(wurzel);
  for (const datei of dateien) {
    fs.mkdirSync(path.dirname(path.join(wurzel, datei)), { recursive: true });
    fs.writeFileSync(path.join(wurzel, datei), "");
  }
  return wurzel;
}

afterEach(() => {
  for (const wurzel of verzeichnisse.splice(0)) fs.rmSync(wurzel, { recursive: true, force: true });
});

describe("unresolvedReferences", () => {
  it("erkennt Bundler-, Jest- und TS2307-Meldungen und normalisiert den Importeur", () => {
    const meldung = [
      'Could not resolve "./packages/QuestionEditor" from "src/Plugins.js"',
      "Cannot find module './plugins/QuestionInput.vue' from '/work/job-1/workspace/src/Plugins.js'",
      "src/a.ts(3,20): error TS2307: Cannot find module './b' or its corresponding type declarations.",
      "Cannot find module 'vue' from 'src/a.ts'",
    ].join("\n");
    expect(unresolvedReferences(meldung)).toEqual([
      { specifier: "./packages/QuestionEditor", importer: "src/Plugins.js" },
      { specifier: "./plugins/QuestionInput.vue", importer: "src/Plugins.js" },
      { specifier: "./b", importer: "src/a.ts" },
    ]);
  });
});

describe("resolutionHints", () => {
  it("nennt die vorhandene Datei samt auflösbarem Spezifizierer", () => {
    const workspace = workspaceMit([
      "src/Plugins.js",
      "src/packages/QuestionEditor.vue",
      "src/packages/QuestionInput.vue",
      "src/util/helper.ts",
      "node_modules/x/QuestionEditor.vue",
    ]);
    const hinweise = resolutionHints({
      workspace,
      message: [
        'Could not resolve "./packages/QuestionEditor" from "src/Plugins.js"',
        "Cannot find module './plugins/QuestionInput.vue' from 'src/Plugins.js'",
        "Cannot find module './helper' from 'src/Plugins.js'",
      ].join("\n"),
    });
    expect(hinweise).toEqual([
      "src/Plugins.js: `./packages/QuestionEditor` ist nicht auflösbar; vorhanden: `src/packages/QuestionEditor.vue` (Import `./packages/QuestionEditor.vue`).",
      "src/Plugins.js: `./plugins/QuestionInput.vue` ist nicht auflösbar; vorhanden: `src/packages/QuestionInput.vue` (Import `./packages/QuestionInput.vue`).",
      "src/Plugins.js: `./helper` ist nicht auflösbar; vorhanden: `src/util/helper.ts` (Import `./util/helper`).",
    ]);
  });

  it("meldet fehlende Dateien und überspringt auflösbare Spezifizierer", () => {
    const workspace = workspaceMit(["src/a.ts", "src/b.ts"]);
    expect(
      resolutionHints({
        workspace,
        message:
          "Cannot find module './b' from 'src/a.ts'\nCannot find module './fehlt' from 'src/a.ts'",
      }),
    ).toEqual([
      "src/a.ts: `./fehlt` ist nicht auflösbar; im Workspace existiert keine Quelldatei namens `fehlt`.",
    ]);
  });

  it("nennt alle nicht auflösbaren relativen Importe der gemeldeten Datei auf einmal", () => {
    const workspace = workspaceMit([
      "src/packages/QuestionInput.vue",
      "src/packages/QuestionList.vue",
      "src/packages/QuestionEditor.vue",
    ]);
    fs.writeFileSync(
      path.join(workspace, "src/Plugins.js"),
      [
        'import QuestionInput from "./packages/QuestionInput";',
        'import QuestionList from "./packages/QuestionList";',
        'import QuestionEditor from "./packages/QuestionEditor.vue";',
        'import { markRaw } from "vue";',
      ].join("\n"),
    );
    expect(
      resolutionHints({
        workspace,
        message: "Cannot find module './packages/QuestionInput' from 'src/Plugins.js'",
      }),
    ).toEqual([
      "src/Plugins.js: `./packages/QuestionInput` ist nicht auflösbar; vorhanden: `src/packages/QuestionInput.vue` (Import `./packages/QuestionInput.vue`).",
      "src/Plugins.js: `./packages/QuestionList` ist nicht auflösbar; vorhanden: `src/packages/QuestionList.vue` (Import `./packages/QuestionList.vue`).",
    ]);
  });

  it("lässt die Meldung ohne Hinweise unverändert", () => {
    expect(withResolutionBlock("Fehler", [])).toBe("Fehler");
    expect(withResolutionBlock("Fehler", ["x"])).toBe(
      "Fehler\n\nNicht auflösbare Importe und vorhandene Dateien:\n- x",
    );
  });
});

describe("Hinweisblock im Prompt", () => {
  const kern = [
    "FAIL __tests__/single-checkbox.spec.js",
    "  ● Test suite failed to run",
    "",
    "    Cannot find module './QuestionInput.vue' from 'src/Plugins.js'",
    "      at Resolver._throwModNotFoundError (node_modules/jest-resolve/build/resolver.js:491:11)",
    "      at Object.<anonymous> (src/Plugins.js:1:1)",
  ].join("\n");
  const fehler = `  console.warn\n    [Vue warn]: ${"x".repeat(5900 - kern.length)}\n${kern}`;
  const hinweis =
    "src/Plugins.js: `./QuestionInput.vue` ist nicht auflösbar; vorhanden: `src/components/QuestionInput.vue` (Import `./components/QuestionInput.vue`).";

  it("geht verloren, wenn er vor dem Fehlerausschnitt angehängt wird", () => {
    expect(fehler.length).toBeLessThan(6000);
    const prompt = renderMigrationPromptTemplate("{{ERROR}}", {
      error: withResolutionBlock(fehler, [hinweis]),
    });
    expect(prompt).not.toContain(hinweis);
  });

  it("bleibt als Anhang nach dem Fehlerausschnitt vollständig erhalten", () => {
    const prompt = renderMigrationPromptTemplate("{{ERROR}}", {
      error: fehler,
      errorAppendix: renderResolutionBlock([hinweis]),
    });
    expect(prompt).toContain("Cannot find module './QuestionInput.vue'");
    expect(prompt).toContain(hinweis);
  });
});
