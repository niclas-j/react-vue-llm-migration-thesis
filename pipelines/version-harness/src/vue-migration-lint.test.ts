import { describe, expect, it } from "vitest";
import { lintVueMigration, renderLintBlock } from "./vue-migration-lint.js";

const rulesFor = (content: string, path = "src/Widget.vue"): string[] =>
  lintVueMigration([{ path, content }]).map((hint) => hint.rule);

describe("lintVueMigration", () => {
  it("erkennt Vue-2-Muster in Skript und Template", () => {
    const content = [
      "<template>",
      '  <child :foo.sync="foo" slot-scope="props" />',
      "</template>",
      "<script>",
      "export default Vue.extend({",
      "  functional: true,",
      '  model: { prop: "value", event: "input" },',
      "  methods: {",
      "    update(next) {",
      '      this.$set(this.state, "a", next);',
      '      this.$emit("input", next);',
      "      console.log(this.$listeners);",
      "    },",
      "  },",
      "});",
      "</script>",
    ].join("\n");
    const rules = rulesFor(content);
    for (const rule of [
      "set-delete",
      "listeners",
      "functional",
      "sync",
      "model-option",
      "slot-syntax",
      "global-api",
      "emit-input",
    ]) {
      expect(rules).toContain(rule);
    }
  });

  it("meldet Vue-3-konforme Zeilen und Kommentare nicht", () => {
    const content = [
      "<template>",
      '  <child @update:value="onUpdate" />',
      "</template>",
      "<script>",
      '// this.$set(state, "a", 1)',
      " * $listeners bleibt hier unerwähnt",
      "export default {",
      "  beforeUnmount() {},",
      '  methods: { emit() { this.$emit("update:value", 1); } },',
      "};",
      "</script>",
      "<style>",
      ".fade-enter-active { opacity: 1; }",
      "</style>",
    ].join("\n");
    expect(rulesFor(content)).toEqual([]);
  });

  it("liefert Pfad, Zeile und gekürztes Snippet", () => {
    const hints = lintVueMigration([
      { path: "src/a.ts", content: "const x = 1;\nthis.$children[0].refresh();\n" },
    ]);
    expect(hints).toEqual([
      {
        path: "src/a.ts",
        line: 2,
        snippet: "this.$children[0].refresh();",
        hint: expect.stringContaining("$children"),
        rule: "children",
      },
    ]);
  });

  it("ignoriert Dateien ohne Quellcode-Endung", () => {
    expect(lintVueMigration([{ path: "README.md", content: "this.$listeners" }])).toEqual([]);
  });
});

describe("renderLintBlock", () => {
  it("liefert leeren Text ohne Treffer", () => {
    expect(renderLintBlock([])).toBe("");
  });

  it("listet Treffer mit Kopfzeile", () => {
    const block = renderLintBlock(
      lintVueMigration([{ path: "src/a.ts", content: 'this.$emit("input", 1);\n' }]),
    );
    expect(block).toContain("Statische Prüfung der aktuellen Closure");
    expect(block).toContain('- src/a.ts:1 `this.$emit("input", 1);` →');
  });

  it("kappt bei mehr als 30 Treffern und zählt je Regel", () => {
    const content = Array.from({ length: 35 }, () => "this.$listeners;").join("\n");
    const block = renderLintBlock(lintVueMigration([{ path: "src/a.ts", content }]));
    expect(block.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(30);
    expect(block).toContain("… und 5 weitere Treffer (gleiche Regeln)");
    expect(block).toContain("Treffer je Regel: listeners=35");
  });
});
