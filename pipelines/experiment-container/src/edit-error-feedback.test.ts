import { describe, expect, it } from "vitest";
import { MigrationResponseError } from "../../version-harness/src/migration-response.js";
import {
  EDIT_ERROR_SEARCH_MAX_CHARS,
  NO_EDIT_OUTPUT_MESSAGE,
  isNoEditAnswer,
  EDIT_ERROR_SEARCH_MAX_LINES,
  OPEN_DIAGNOSIS_INTRO,
  TRUNCATION_MARK,
  editFailureFiles,
  renderEditFailureBlock,
  renderOpenDiagnosisBlock,
  searchExcerpt,
} from "./edit-error-feedback.js";

describe("searchExcerpt", () => {
  it("keeps a short SEARCH text unchanged", () => {
    expect(searchExcerpt("const a = 1;\nconst b = 2;")).toBe("const a = 1;\nconst b = 2;");
    const exact = Array.from({ length: EDIT_ERROR_SEARCH_MAX_LINES }, (_, i) => `l${i}`).join("\n");
    expect(searchExcerpt(exact)).toBe(exact);
  });

  it("cuts after the line limit and marks the cut", () => {
    const lines = Array.from({ length: EDIT_ERROR_SEARCH_MAX_LINES + 1 }, (_, i) => `l${i}`);
    expect(searchExcerpt(lines.join("\n"))).toBe(
      `${lines.slice(0, EDIT_ERROR_SEARCH_MAX_LINES).join("\n")}\n${TRUNCATION_MARK}`,
    );
  });

  it("cuts after the character limit and marks the cut", () => {
    const long = "x".repeat(EDIT_ERROR_SEARCH_MAX_CHARS + 1);
    expect(searchExcerpt(long)).toBe(
      `${"x".repeat(EDIT_ERROR_SEARCH_MAX_CHARS)}\n${TRUNCATION_MARK}`,
    );
    expect(searchExcerpt("x".repeat(EDIT_ERROR_SEARCH_MAX_CHARS))).toBe(
      "x".repeat(EDIT_ERROR_SEARCH_MAX_CHARS),
    );
  });
});

describe("renderEditFailureBlock", () => {
  it("shows the SEARCH text that was not found", () => {
    expect(
      renderEditFailureBlock({
        klasse: "search-nicht-gefunden",
        datei: "src/a.ts",
        searchText: "const a = 1;",
      }),
    ).toBe(
      "Dieser SEARCH-Text wurde in `src/a.ts` nicht gefunden:\n--- SEARCH-Text ---\nconst a = 1;\n--- Ende SEARCH-Text ---",
    );
  });

  it("names the match count of an ambiguous SEARCH text", () => {
    expect(
      renderEditFailureBlock({
        klasse: "search-mehrdeutig",
        datei: "src/a.ts",
        searchText: "x();",
        matchCount: 3,
      }),
    ).toBe(
      "Dieser SEARCH-Text kommt in `src/a.ts` mehrfach vor (3 Treffer); er muss dort genau einmal vorkommen:\n--- SEARCH-Text ---\nx();\n--- Ende SEARCH-Text ---",
    );
  });

  it("explains empty and ineffective edits in a sentence", () => {
    expect(renderEditFailureBlock({ klasse: "search-leer", datei: "src/a.ts" })).toBe(
      "Der SEARCH-Block eines Edits für `src/a.ts` war leer.",
    );
    expect(renderEditFailureBlock({ klasse: "search-wirkungslos", files: ["src/a.ts"] })).toBe(
      "In jedem Edit deiner letzten Antwort waren SEARCH und REPLACE identisch.",
    );
  });

  it("is empty without a single failing block", () => {
    expect(renderEditFailureBlock(undefined)).toBe("");
    expect(renderEditFailureBlock({ klasse: "kein-edit" })).toBe("");
    expect(renderEditFailureBlock({ klasse: "datei-fehlt", datei: "src/missing.ts" })).toBe("");
    expect(renderEditFailureBlock({ klasse: "search-nicht-gefunden", datei: "src/a.ts" })).toBe("");
  });
});

describe("editFailureFiles", () => {
  it("returns the target file of the failing edit, else the addressed files", () => {
    expect(editFailureFiles(undefined)).toEqual([]);
    expect(editFailureFiles({ klasse: "kein-edit" })).toEqual([]);
    expect(editFailureFiles({ klasse: "search-nicht-gefunden", datei: "src/a.ts" })).toEqual([
      "src/a.ts",
    ]);
    expect(
      editFailureFiles({ klasse: "search-wirkungslos", files: ["src/a.ts", "src/b.ts"] }),
    ).toEqual(["src/a.ts", "src/b.ts"]);
  });
});

describe("renderOpenDiagnosisBlock", () => {
  it("is empty without an earlier check", () => {
    expect(renderOpenDiagnosisBlock(null)).toBe("");
  });

  it("repeats summary and text of the last check under a short heading", () => {
    expect(renderOpenDiagnosisBlock({ summary: "Satz.", text: "t: expected 1 to be 2" })).toBe(
      `${OPEN_DIAGNOSIS_INTRO} Satz.\n--- Diagnose ---\nt: expected 1 to be 2\n--- Ende Diagnose ---`,
    );
  });

  it("never emits a code fence: the profiles put the error text inside one", () => {
    const blocks = [
      renderOpenDiagnosisBlock({ summary: "Satz.", text: "t" }),
      renderEditFailureBlock({ klasse: "search-nicht-gefunden", datei: "a.ts", searchText: "x" }),
      renderEditFailureBlock({ klasse: "search-mehrdeutig", datei: "a.ts", searchText: "x" }),
    ];
    for (const block of blocks) expect(block).not.toContain("```");
  });

  it("excerpts a long diagnosis like the error text of a round", () => {
    const block = renderOpenDiagnosisBlock({ summary: "Satz.", text: "y".repeat(20_000) });
    expect(block.length).toBeLessThan(6_500);
    expect(block.startsWith(`${OPEN_DIAGNOSIS_INTRO} Satz.\n--- Diagnose ---\ny`)).toBe(true);
  });
});

describe("isNoEditAnswer", () => {
  it("holds only for an answer without any edit or file block", () => {
    expect(
      isNoEditAnswer(new MigrationResponseError("missing-output", NO_EDIT_OUTPUT_MESSAGE)),
    ).toBe(true);
    expect(isNoEditAnswer(null)).toBe(false);
    expect(
      isNoEditAnswer(
        new MigrationResponseError(
          "missing-output",
          `${NO_EDIT_OUTPUT_MESSAGE}\nUnerwartet: other.tsx`,
          ["other.tsx"],
        ),
      ),
    ).toBe(false);
    expect(
      isNoEditAnswer(
        new MigrationResponseError(
          "missing-output",
          "Modellantwort lässt erwartete Dateien aus: cross.tsx",
        ),
      ),
    ).toBe(false);
    expect(isNoEditAnswer(new MigrationResponseError("invalid-edit", NO_EDIT_OUTPUT_MESSAGE))).toBe(
      false,
    );
  });
});
