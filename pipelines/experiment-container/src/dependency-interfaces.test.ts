import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderMigrationPromptTemplate } from "../../experiment-core/src/index.js";
import {
  componentInterface,
  dependencyInterfaceFeedbackRound,
  renderDependencyInterfacesBlock,
  scanDependencyInterfaces,
} from "./dependency-interfaces.js";

const wurzeln: string[] = [];

function workspaceMit(dateien: Record<string, string>): string {
  const wurzel = fs.mkdtempSync(path.join(os.tmpdir(), "dep-interfaces-"));
  wurzeln.push(wurzel);
  for (const [datei, inhalt] of Object.entries(dateien)) {
    fs.mkdirSync(path.dirname(path.join(wurzel, datei)), { recursive: true });
    fs.writeFileSync(path.join(wurzel, datei), inhalt);
  }
  return wurzel;
}

afterEach(() => {
  for (const wurzel of wurzeln.splice(0)) fs.rmSync(wurzel, { recursive: true, force: true });
});

const LABELED_INPUT = `<template><input /></template>
<script>
export default {
  props: {
    ...basisProps,
    value: { type: [String, Number], default: '' },
    // Kommentar
    label: String,
    tooltip: { type: Object, default: () => ({ a: 1 }) },
  },
  methods: {
    onInput(value) { this.$emit('update:value', value); },
    onBlur(event) { this.$emit('blur', event); },
  },
};
</script>`;

describe("scanDependencyInterfaces", () => {
  it("löst Pfad-Aliase über tsconfig-extends und Index-Re-Exporte auf", () => {
    const workspace = workspaceMit({
      "tsconfig.json":
        '{ "extends": "./tsconfig.paths.json", "compilerOptions": { "strict": true, } }',
      "tsconfig.paths.json":
        '{ "compilerOptions": { /* Aliase */ "baseUrl": ".", "paths": { "@components/*": ["pkg/components/*"] } } }',
      "pkg/components/Form/LabeledInput/index.ts":
        "export { default as LabeledInput } from './LabeledInput.vue';",
      "pkg/components/Form/LabeledInput/LabeledInput.vue": LABELED_INPUT,
      "shell/form/UnitInput.vue":
        "<script>\nimport { LabeledInput } from '@components/Form/LabeledInput';\nimport Local from './Local.vue';\nimport { x } from 'vue';\n</script>",
      "shell/form/Local.vue":
        "<script>\nexport default { emits: ['change'], props: ['a', 'b'] };\n</script>",
    });
    const eintraege = scanDependencyInterfaces({
      workspace,
      closureFiles: ["shell/form/UnitInput.vue"],
    });
    expect(eintraege).toEqual([
      {
        name: "LabeledInput",
        file: "pkg/components/Form/LabeledInput/LabeledInput.vue",
        props: ["value", "label", "tooltip", "...basisProps"],
        emits: ["update:value", "blur"],
      },
      { name: "Local", file: "shell/form/Local.vue", props: ["a", "b"], emits: ["change"] },
    ]);
    expect(renderDependencyInterfacesBlock(eintraege).split("\n")[1]).toBe(
      "- `LabeledInput` (`pkg/components/Form/LabeledInput/LabeledInput.vue`): Props `value`, `label`, `tooltip`, `...basisProps`; emittierte Events `update:value`, `blur`",
    );
  });

  it("überspringt Closure-Dateien und liefert ohne Treffer einen leeren Block", () => {
    const workspace = workspaceMit({
      "src/A.vue": "<script>\nimport B from './B.vue';\n</script>",
      "src/B.vue": "<script>\nexport default { props: { x: Number } };\n</script>",
    });
    expect(
      scanDependencyInterfaces({ workspace, closureFiles: ["src/A.vue", "src/B.vue"] }),
    ).toEqual([]);
    expect(renderDependencyInterfacesBlock([])).toBe("");
  });

  it("liest defineProps und defineEmits aus script setup", () => {
    const workspace = workspaceMit({
      "src/C.vue":
        "<script setup lang=\"ts\">\nconst props = defineProps<{ modelValue: string; disabled?: boolean }>();\nconst emit = defineEmits(['update:modelValue']);\n</script>",
    });
    expect(componentInterface(workspace, "src/C.vue", "C")).toEqual({
      name: "C",
      file: "src/C.vue",
      props: ["modelValue", "disabled"],
      emits: ["update:modelValue"],
    });
  });
});

describe("dependencyInterfaceFeedbackRound", () => {
  it("liefert die Runde, ab der der Block angehängt wird", () => {
    expect(dependencyInterfaceFeedbackRound(undefined)).toBeNull();
    expect(dependencyInterfaceFeedbackRound("off")).toBeNull();
    expect(dependencyInterfaceFeedbackRound("after-round-1")).toBe(1);
    expect(dependencyInterfaceFeedbackRound("after-round-3")).toBe(3);
  });
});

describe("Anhang an die Assertion-Fehler", () => {
  it("steht vollständig nach dem gekürzten Fehlerausschnitt", () => {
    const block = renderDependencyInterfacesBlock([
      { name: "RadioGroup", file: "src/RadioGroup.vue", props: ["value"], emits: ["update:value"] },
    ]);
    const prompt = renderMigrationPromptTemplate("{{FAILURES}}", {
      failures: ["x".repeat(7000)],
      failuresAppendix: block,
    });
    expect(prompt.endsWith(block)).toBe(true);
    expect(prompt).toContain("update:value");
  });

  it("fehlt ohne Anhang", () => {
    const prompt = renderMigrationPromptTemplate("{{FAILURES}}", { failures: ["expected 1"] });
    expect(prompt).not.toContain("Schnittstellen");
  });
});
