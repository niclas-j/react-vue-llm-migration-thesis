import { describe, expect, it } from "vitest";
import {
  CHANGED_FILES_INTRO,
  ConversationFileState,
  UNCHANGED_FILES_INTRO,
  renderChangedFilesBlock,
  renderConversationFeedback,
} from "./repair-conversation.js";

describe("ConversationFileState", () => {
  it("liefert nur Dateien, deren Arbeitsbaumstand vom zuletzt gezeigten abweicht", () => {
    const state = new ConversationFileState();
    state.noteModelFiles(
      new Map([
        ["a.ts", "A\n"],
        ["b.ts", "B\n"],
      ]),
    );
    const tree: Record<string, string | null> = { "a.ts": "A\n", "b.ts": "B2\n", "c.ts": null };
    const read = (file: string) => tree[file];
    expect(state.takeChanged(["a.ts", "b.ts", "c.ts"], read)).toEqual([
      { path: "b.ts", content: "B2\n" },
      { path: "c.ts", content: null },
    ]);
    expect(state.takeChanged(["a.ts", "b.ts", "c.ts"], read)).toEqual([]);
    // Harness-Normalisierung nach einer Modellausgabe gilt als Änderung.
    state.noteModelFiles(new Map([["a.ts", 'import x from "./x.ts";\n']]));
    tree["a.ts"] = 'import x from "./x";\n';
    expect(state.takeChanged(["a.ts"], read)).toEqual([
      { path: "a.ts", content: 'import x from "./x";\n' },
    ]);
    // An unchanged file is shown again only on request; `always` does not add files.
    expect(state.takeChanged(["a.ts", "b.ts"], read)).toEqual([]);
    expect(state.takeChanged(["a.ts", "b.ts"], read, new Set(["b.ts", "z.ts"]))).toEqual([
      { path: "b.ts", content: "B2\n", unchanged: true },
    ]);
    expect(state.takeChanged(["a.ts", "b.ts"], read)).toEqual([]);
    // A requested file that did change is an ordinary changed file.
    tree["b.ts"] = "B3\n";
    expect(state.takeChanged(["a.ts", "b.ts"], read, new Set(["b.ts"]))).toStrictEqual([
      { path: "b.ts", content: "B3\n" },
    ]);
  });
});

describe("renderConversationFeedback", () => {
  const template =
    "{{EDIT_FORMAT_BLOCK}}Module {{ERROR_KIND}}.\n```\n{{ERROR}}\n```\n\n{{CONTEXT_FILES_BLOCK}}{{CHANGED_FILES_BLOCK}}Ende";

  it("setzt Formatanweisung, Fehler mit Anhang und Blöcke ein; leere Blöcke verschwinden", () => {
    expect(
      renderConversationFeedback(template, {
        error: "TS2339",
        errorAppendix: "Hinweis",
        errorKind: "haben Typfehler",
        editFormat: "FORMAT",
      }),
    ).toBe("FORMAT\n\nModule haben Typfehler.\n```\nTS2339\n\nHinweis\n```\n\nEnde");
    expect(renderConversationFeedback(template, { error: "E" })).toBe(
      "Module haben Ausführungsfehler.\n```\nE\n```\n\nEnde",
    );
  });

  it("ersetzt in eingesetztem Text keine Platzhalter erneut", () => {
    const changed = renderChangedFilesBlock([
      { path: "a.vue", content: "<p>{{ERROR}}</p>", role: "ENTRY" },
    ]);
    const rendered = renderConversationFeedback(template, { error: "E", changedFiles: changed });
    expect(rendered).toContain(
      `${CHANGED_FILES_INTRO}\n### ENTRY: a.vue\n\`\`\`\n<p>{{ERROR}}</p>\n\`\`\``,
    );
  });

  it("kürzt Fehler auf dieselbe 6000-Zeichen-Grenze wie der zustandslose Modus", () => {
    const rendered = renderConversationFeedback("{{FAILURES}}", { failures: ["x".repeat(9000)] });
    expect(rendered.length).toBeLessThan(6200);
  });
});

describe("ERROR_SUMMARY", () => {
  it("renders the sentence of the error kind next to the raw kind", () => {
    expect(
      renderConversationFeedback("{{ERROR_SUMMARY}}|{{ERROR_KIND}}|{{ERROR}}", {
        errorKind: "invalid-edit",
        error: "E",
      }),
    ).toBe(
      "Mindestens ein SEARCH/REPLACE-Edit deiner letzten Antwort ließ sich nicht anwenden.|invalid-edit|E",
    );
    expect(renderConversationFeedback("{{ERROR_SUMMARY}}", { errorKind: "new-kind" })).toBe(
      "Die Prüfung der migrierten Module ist fehlgeschlagen (new-kind).",
    );
  });

  it("does not expand placeholders inside the error text", () => {
    expect(
      renderConversationFeedback("{{ERROR}}", {
        errorKind: "collection",
        error: "{{ERROR_SUMMARY}}",
      }),
    ).toBe("{{ERROR_SUMMARY}}");
  });
});

describe("renderChangedFilesBlock with re-shown files", () => {
  it("keeps changed files under the usual intro and unchanged ones in a block of their own", () => {
    const changed = { path: "a.ts", content: "A\n", role: "ENTRY" };
    const unchanged = { path: "b.ts", content: "B\n", role: "MODUL", unchanged: true as const };
    const fence = "```";
    expect(renderChangedFilesBlock([unchanged])).toBe(
      `${UNCHANGED_FILES_INTRO}\n### MODUL: b.ts\n${fence}\nB\n\n${fence}\n\n`,
    );
    expect(renderChangedFilesBlock([unchanged, changed])).toBe(
      `${renderChangedFilesBlock([changed])}${renderChangedFilesBlock([unchanged])}`,
    );
    expect(renderChangedFilesBlock([changed]).startsWith(`${CHANGED_FILES_INTRO}\n`)).toBe(true);
    expect(renderChangedFilesBlock([changed])).not.toContain(UNCHANGED_FILES_INTRO);
  });
});
