import { describe, expect, test } from "vitest";
import { modelAuthoredArtifacts } from "./ast-evidence";
import { categorizeRun, type ClassificationArtifactText } from "./fault-categorizer";
import { validateFaultClassification } from "./fault-classification-validator";

function input(artifactTexts: ClassificationArtifactText[]) {
  return {
    sourcePath: "/tmp/run-result.json",
    sha256: "b".repeat(64),
    classifiedAt: "2026-09-02T00:00:00.000Z",
    artifactTexts,
  };
}

function artifact(
  role: ClassificationArtifactText["role"],
  sourcePath: string,
  content: string,
): ClassificationArtifactText {
  return { role, sourcePath, content, sourcePointer: `artifact:${role}:${sourcePath}` };
}

function vueRun(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    schemaVersion: "version-run-result-v5",
    repo: "example/repository",
    symbol: { id: "S2:src/Example.vue#Example", stufe: "S2" },
    framework: "vue",
    versions: { from: "2", to: "3" },
    eligibility: { eligible: true },
    terminal: { outcome: "fail" },
    triage: "assertion-fail",
    outcome: { pass: false, numPassed: 1, numFailed: 1 },
    ...overrides,
  };
}

function reactRun(overrides: Record<string, unknown> = {}): Record<string, any> {
  return vueRun({
    framework: "react",
    objective: {
      source: { name: "react", version: "17.0.2" },
      target: { name: "react", version: "18.2.0" },
    },
    versions: { from: "17.0.2", to: "18.2.0" },
    ...overrides,
  });
}

function assertionDetail(detail: string): Record<string, unknown> {
  return { failure: { reason: "assertion-fail", detail } };
}

function classify(result: Record<string, any>, artifacts: ClassificationArtifactText[]) {
  return validateFaultClassification(categorizeRun(result, input(artifacts)));
}

function faultIds(classification: ReturnType<typeof categorizeRun>): string[] {
  return classification.faults.map((fault) => fault.faultId);
}

function pointers(classification: ReturnType<typeof categorizeRun>, faultId: string): string[] {
  return (
    classification.faults
      .find((fault) => fault.faultId === faultId)
      ?.evidence.flatMap((item) => item.pointers) ?? []
  );
}

const MISSING_EVENT_RUN = vueRun({
  ...assertionDetail("Komponenten-Event fehlt."),
  tests: {
    plan: { runner: "vitest", files: ["tests/Example.test.ts"] },
    executions: [
      {
        status: 1,
        stderr:
          "Received has value: undefined\n" +
          "> expect(wrapper.emitted('save')).toHaveLength(1)\n" +
          "at tests/Example.test.ts:12:45",
      },
    ],
  },
  artifacts: {
    files: [
      { sourcePath: "src/Example.vue", category: "model" },
      { sourcePath: "tests/Example.test.ts", category: "test" },
    ],
  },
});

const SAVE_TEST = artifact(
  "test",
  "tests/Example.test.ts",
  "import Example from '@src/Example.vue';\n" +
    "const wrapper = mount(Example);\n" +
    "expect(wrapper.emitted('save')).toHaveLength(1);\n",
);

const SAVE_SOURCE = artifact(
  "source",
  "src/Example.vue",
  "<script>\nexport default {\n  methods: {\n    submit() {\n      this.$emit('save', 1);\n    },\n  },\n};\n</script>\n",
);

describe("R1 — Vue-Event wird nicht mehr emittiert", () => {
  test("belegt ein in Quelle und Test verankertes, im Kandidaten fehlendes Event", () => {
    const classification = classify(MISSING_EVENT_RUN, [
      SAVE_TEST,
      SAVE_SOURCE,
      artifact(
        "model",
        "src/Example.vue",
        "<script setup>\nfunction submit() {\n  console.log('submit');\n}\n</script>\n",
      ),
    ]);
    expect(faultIds(classification)).toContain("fault-det-vue-event-not-emitted");
  });

  test("trifft nicht, wenn der Kandidat das Event emittiert", () => {
    const classification = classify(MISSING_EVENT_RUN, [
      SAVE_TEST,
      SAVE_SOURCE,
      artifact(
        "model",
        "src/Example.vue",
        "<script setup>\nconst emit = defineEmits(['save']);\nfunction submit() {\n  emit('save', 1);\n}\n</script>\n",
      ),
    ]);
    expect(faultIds(classification)).not.toContain("fault-det-vue-event-not-emitted");
  });

  test("trifft nicht, wenn der Kandidat das Event nur typisiert deklariert", () => {
    const classification = classify(MISSING_EVENT_RUN, [
      SAVE_TEST,
      SAVE_SOURCE,
      artifact(
        "model",
        "src/Example.vue",
        '<script setup lang="ts">\nconst emit = defineEmits<{ save: [value: number] }>();\n</script>\n',
      ),
    ]);
    expect(faultIds(classification)).not.toContain("fault-det-vue-event-not-emitted");
  });

  test("trifft nicht, wenn die Quelle das Event gar nicht emittiert", () => {
    const classification = classify(MISSING_EVENT_RUN, [
      SAVE_TEST,
      artifact("source", "src/Example.vue", "<script>\nexport default {};\n</script>\n"),
      artifact("model", "src/Example.vue", "<script setup>\n</script>\n"),
    ]);
    expect(faultIds(classification)).not.toContain("fault-det-vue-event-not-emitted");
  });
});

const TYPE_ERROR_RUN = vueRun(
  assertionDetail("TypeError: Cannot read properties of undefined (reading 'items')"),
);

describe("R3 — this im setup-Kontext", () => {
  test("belegt this in script setup", () => {
    const classification = classify(TYPE_ERROR_RUN, [
      artifact("model", "src/List.vue", "<script setup>\nconst items = this.items;\n</script>\n"),
    ]);
    expect(faultIds(classification)).toContain("fault-det-vue-this-in-setup");
    expect(pointers(classification, "fault-det-vue-this-in-setup")).toContain(
      "artifact:model:src/List.vue#L2",
    );
  });

  test("trifft nicht bei this innerhalb einer function im setup", () => {
    const classification = classify(TYPE_ERROR_RUN, [
      artifact(
        "model",
        "src/List.vue",
        "<script>\nexport default {\n  setup() {\n    const handler = function () {\n      return this.value;\n    };\n    return { handler };\n  },\n};\n</script>\n",
      ),
    ]);
    expect(faultIds(classification)).not.toContain("fault-det-vue-this-in-setup");
  });

  test("trifft nicht bei this in Options-API-Methoden", () => {
    const classification = classify(TYPE_ERROR_RUN, [
      artifact(
        "model",
        "src/List.vue",
        "<script>\nexport default {\n  data() {\n    return { items: [] };\n  },\n  methods: {\n    load() {\n      return this.items;\n    },\n  },\n};\n</script>\n",
      ),
    ]);
    expect(faultIds(classification)).not.toContain("fault-det-vue-this-in-setup");
  });
});

describe("R4 — entfernte Vue-2-Instanz-API", () => {
  test("belegt $on und ordnet den Subtyp aus dem Lexikon zu", () => {
    const classification = classify(
      vueRun(assertionDetail("TypeError: bus.$on is not a function")),
      [
        artifact(
          "model",
          "src/Bus.vue",
          "<script setup>\nimport bus from '../bus';\nbus.$on('change', () => {});\n</script>\n",
        ),
      ],
    );
    expect(faultIds(classification)).toContain("fault-det-vue-removed-instance-api-on");
    const fault = classification.faults.find(
      (item) => item.faultId === "fault-det-vue-removed-instance-api-on",
    );
    expect(fault?.subtype).toBe("EVENT_FORM_BINDING");
    expect(pointers(classification, "fault-det-vue-removed-instance-api-on")).toContain(
      "artifact:model:src/Bus.vue#L3",
    );
  });

  test("verwechselt $once nicht mit $on", () => {
    const classification = classify(
      vueRun(assertionDetail("TypeError: bus.$once is not a function")),
      [
        artifact(
          "model",
          "src/Bus.vue",
          "<script setup>\nimport bus from '../bus';\nbus.$once('change', () => {});\n</script>\n",
        ),
      ],
    );
    expect(faultIds(classification)).toContain("fault-det-vue-removed-instance-api-once");
    expect(faultIds(classification)).not.toContain("fault-det-vue-removed-instance-api-on");
  });

  test("trifft nicht, wenn die Diagnostik die API nicht nennt", () => {
    const classification = classify(vueRun(assertionDetail("Vue is not defined")), [
      artifact(
        "model",
        "src/Bus.vue",
        "<script setup>\nimport bus from '../bus';\nbus.$on('change', () => {});\n</script>\n",
      ),
    ]);
    expect(faultIds(classification).filter((id) => id.includes("removed-instance-api"))).toEqual(
      [],
    );
  });

  test("trifft nicht, wenn der Kandidat die genannte API nicht verwendet", () => {
    const classification = classify(
      vueRun(assertionDetail("TypeError: this.$set is not a function")),
      [
        artifact(
          "model",
          "src/Bus.vue",
          "<script setup>\nimport { reactive } from 'vue';\nconst state = reactive({});\nstate.a = 1;\n</script>\n",
        ),
      ],
    );
    expect(faultIds(classification).filter((id) => id.includes("removed-instance-api"))).toEqual(
      [],
    );
  });
});

const REFERENCE_ERROR_RUN = vueRun(
  assertionDetail("ReferenceError: getCurrentInstance is not defined"),
);

describe("R5 — fehlendes Import-Binding", () => {
  test("belegt einen Bezeichner ohne Import und ohne Deklaration", () => {
    const classification = classify(REFERENCE_ERROR_RUN, [
      artifact(
        "model",
        "src/Widget.vue",
        "<script setup>\nconst instance = getCurrentInstance();\n</script>\n",
      ),
    ]);
    expect(faultIds(classification)).toContain("fault-det-missing-import-binding");
    expect(pointers(classification, "fault-det-missing-import-binding")).toContain(
      "artifact:model:src/Widget.vue#L2",
    );
  });

  test("trifft nicht, wenn der Bezeichner importiert ist", () => {
    const classification = classify(REFERENCE_ERROR_RUN, [
      artifact(
        "model",
        "src/Widget.vue",
        "<script setup>\nimport { getCurrentInstance } from 'vue';\nconst instance = getCurrentInstance();\n</script>\n",
      ),
    ]);
    expect(faultIds(classification)).not.toContain("fault-det-missing-import-binding");
  });

  test("trifft nicht bei Browser-Globals, die im Testumfeld fehlen", () => {
    const classification = classify(
      vueRun(assertionDetail("ReferenceError: ResizeObserver is not defined")),
      [
        artifact(
          "model",
          "src/Widget.vue",
          "<script setup>\nconst observer = new ResizeObserver(() => {});\n</script>\n",
        ),
      ],
    );
    expect(faultIds(classification)).not.toContain("fault-det-missing-import-binding");
  });

  test("trifft nicht bei Compiler-Makros", () => {
    const classification = classify(
      vueRun(assertionDetail("ReferenceError: defineProps is not defined")),
      [
        artifact(
          "model",
          "src/Widget.vue",
          "<script setup>\nconst props = defineProps({ value: String });\n</script>\n",
        ),
      ],
    );
    expect(faultIds(classification)).not.toContain("fault-det-missing-import-binding");
  });

  test("markiert 'X is not defined' als REFERENCE_ERROR mit Bezeichner im Diagnosecode", () => {
    const classification = classify(REFERENCE_ERROR_RUN, []);
    const observation = classification.evidence.observations.find((item) =>
      item.diagnostic.tags.includes("REFERENCE_ERROR"),
    );
    expect(observation?.diagnostic.code).toBe("getCurrentInstance");
  });
});

describe("R6 — Legacy-React-Root-API", () => {
  const ROOT_RUN = reactRun(
    assertionDetail(
      "Warning: ReactDOM.render is no longer supported in React 18. Use createRoot instead.",
    ),
  );

  test("belegt ReactDOM.render im Kandidaten", () => {
    const classification = classify(ROOT_RUN, [
      artifact(
        "model",
        "src/index.jsx",
        "import ReactDOM from 'react-dom';\nimport App from './App';\nReactDOM.render(<App />, document.getElementById('root'));\n",
      ),
    ]);
    expect(faultIds(classification)).toContain("fault-det-react-legacy-root-api");
    expect(pointers(classification, "fault-det-react-legacy-root-api")).toContain(
      "artifact:model:src/index.jsx#L3",
    );
  });

  test("belegt ein benannt importiertes render aus react-dom", () => {
    const classification = classify(ROOT_RUN, [
      artifact(
        "model",
        "src/index.jsx",
        "import { render } from 'react-dom';\nimport App from './App';\nrender(<App />, document.getElementById('root'));\n",
      ),
    ]);
    expect(faultIds(classification)).toContain("fault-det-react-legacy-root-api");
  });

  test("trifft nicht bei createRoot aus react-dom/client", () => {
    const classification = classify(ROOT_RUN, [
      artifact(
        "model",
        "src/index.jsx",
        "import { createRoot } from 'react-dom/client';\nimport App from './App';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
      ),
    ]);
    expect(faultIds(classification)).not.toContain("fault-det-react-legacy-root-api");
  });

  test("trifft nicht ohne passende Diagnostik", () => {
    const classification = classify(reactRun(assertionDetail("expected 1, received 0")), [
      artifact(
        "model",
        "src/index.jsx",
        "import ReactDOM from 'react-dom';\nReactDOM.render(<App />, document.body);\n",
      ),
    ]);
    expect(faultIds(classification)).not.toContain("fault-det-react-legacy-root-api");
  });
});

describe("Nicht parsebare Modellartefakte", () => {
  test("erzeugen keine AST-Fault und keine Exception", () => {
    const broken = artifact(
      "model",
      "src/Broken.vue",
      "<script setup>\nconst count = ref(0);\nif (count { return this.$on;\n</script>\n",
    );
    const classification = classify(
      vueRun(assertionDetail("ReferenceError: getCurrentInstance is not defined")),
      [broken],
    );
    expect(
      faultIds(classification).filter((id) =>
        [
          "fault-det-vue-event-not-emitted",
          "fault-det-vue-ref-without-value",
          "fault-det-vue-this-in-setup",
          "fault-det-missing-import-binding",
          "fault-det-react-legacy-root-api",
        ].includes(id),
      ),
    ).toEqual([]);
    expect(faultIds(classification).filter((id) => id.includes("removed-instance-api"))).toEqual(
      [],
    );
  });
});

describe("Modellautorschaft", () => {
  test("verwirft unveraenderte Kontextdateien und behaelt geschriebene Artefakte", () => {
    const unchanged = artifact("model", "shell/plugins/i18n.js", "Vue.use(i18n);\n");
    const changed = artifact("model", "src/Widget.vue", "<script setup>\n</script>\n");
    const ohneGegenstueck = artifact("model", "src/Neu.vue", "<script setup>\n</script>\n");
    const artifacts = [
      unchanged,
      artifact("source", "shell/plugins/i18n.js", "  Vue.use(i18n);\n\n"),
      changed,
      artifact("source", "src/Widget.vue", "<script>\nexport default {};\n</script>\n"),
      ohneGegenstueck,
    ];
    expect(
      modelAuthoredArtifacts(artifacts)
        .filter((item) => item.role === "model")
        .map((item) => item.sourcePath),
    ).toEqual(["src/Widget.vue", "src/Neu.vue"]);
  });

  test("gated eine Regel aus, wenn der Beleg in einer unveraenderten Datei steht", () => {
    const kontext = "import Vue from 'vue';\nexport default Vue.extend({});\n";
    const withSource = classify(
      vueRun(assertionDetail("TypeError: Vue.extend is not a function")),
      [
        artifact("model", "shell/mixins/labeled.ts", kontext),
        artifact("source", "shell/mixins/labeled.ts", kontext),
      ],
    );
    expect(faultIds(withSource)).toEqual([]);
    const withoutSource = classify(
      vueRun(assertionDetail("TypeError: Vue.extend is not a function")),
      [artifact("model", "shell/mixins/labeled.ts", kontext)],
    );
    expect(faultIds(withoutSource)).toContain("fault-det-vue-removed-instance-api-vue-extend");
  });
});

const TEMPLATE_RUN = vueRun(assertionDetail("expected 1, received 0"));
const TEMPLATE_RUN_OHNE_SYMPTOM = vueRun(
  assertionDetail("SyntaxError: Unexpected token in shell/components/form/Select.vue"),
);

function sfc(template: string, script = ""): string {
  return `<template>\n${template}\n</template>\n${script}`;
}

describe("Template-Regel d — alte Slot-Syntax", () => {
  test("belegt slot-scope im Kandidaten", () => {
    const classification = classify(TEMPLATE_RUN, [
      artifact("model", "src/List.vue", sfc('  <Row slot-scope="props">{{ props.a }}</Row>')),
    ]);
    expect(faultIds(classification)).toContain("fault-det-vue-template-legacy-slot");
    expect(pointers(classification, "fault-det-vue-template-legacy-slot")).toContain(
      "artifact:model:src/List.vue#L2",
    );
  });

  test("trifft nicht bei v-slot", () => {
    const classification = classify(TEMPLATE_RUN, [
      artifact("model", "src/List.vue", sfc('  <Row v-slot:default="props">{{ props.a }}</Row>')),
    ]);
    expect(faultIds(classification)).not.toContain("fault-det-vue-template-legacy-slot");
  });

  test("trifft nicht ohne passendes Symptom", () => {
    const classification = classify(TEMPLATE_RUN_OHNE_SYMPTOM, [
      artifact("model", "src/List.vue", sfc('  <Row slot-scope="props">{{ props.a }}</Row>')),
    ]);
    expect(faultIds(classification)).not.toContain("fault-det-vue-template-legacy-slot");
  });
});

describe("Template-Regel e — entfernte Instanzeigenschaften", () => {
  test("belegt $listeners und $scopedSlots im Template", () => {
    const classification = classify(TEMPLATE_RUN, [
      artifact(
        "model",
        "src/Select.vue",
        sfc(
          '  <VSelect v-on="$listeners" />\n  <span v-for="(_, s) of $scopedSlots">{{ s }}</span>',
        ),
      ),
    ]);
    expect(faultIds(classification)).toContain("fault-det-vue-template-removed-instance-property");
  });

  test("trifft nicht bei $attrs und $slots", () => {
    const classification = classify(TEMPLATE_RUN, [
      artifact(
        "model",
        "src/Select.vue",
        sfc('  <VSelect v-bind="$attrs" />\n  <span v-for="(_, s) of $slots">{{ s }}</span>'),
      ),
    ]);
    expect(faultIds(classification)).not.toContain(
      "fault-det-vue-template-removed-instance-property",
    );
  });

  test("trifft nicht, wenn der Beleg nur im Skript steht", () => {
    const classification = classify(TEMPLATE_RUN, [
      artifact(
        "model",
        "src/Select.vue",
        sfc("  <VSelect />", "<script setup>\nconst all = { listeners: 1 };\n</script>\n"),
      ),
    ]);
    expect(faultIds(classification)).not.toContain(
      "fault-det-vue-template-removed-instance-property",
    );
  });
});

describe("Template-Regel f — .value trotz Auto-Unwrapping", () => {
  test("belegt den .value-Zugriff auf eine entpackte Ref", () => {
    const classification = classify(TEMPLATE_RUN, [
      artifact(
        "model",
        "src/Counter.vue",
        sfc(
          "  <span>{{ items.value.length }}</span>",
          "<script setup>\nimport { ref } from 'vue';\nconst items = ref([]);\n</script>\n",
        ),
      ),
    ]);
    expect(faultIds(classification)).toContain("fault-det-vue-template-ref-value");
    expect(pointers(classification, "fault-det-vue-template-ref-value")).toContain(
      "artifact:model:src/Counter.vue#L2",
    );
  });

  test("trifft nicht bei .value im Skript", () => {
    const classification = classify(TEMPLATE_RUN, [
      artifact(
        "model",
        "src/Counter.vue",
        sfc(
          "  <span>{{ items.length }}</span>",
          "<script setup>\nimport { ref } from 'vue';\nconst items = ref([]);\nitems.value.push(1);\n</script>\n",
        ),
      ),
    ]);
    expect(faultIds(classification)).not.toContain("fault-det-vue-template-ref-value");
  });

  test("trifft nicht, wenn der Ref-Inhalt selbst einen value-Schluessel traegt", () => {
    const classification = classify(TEMPLATE_RUN, [
      artifact(
        "model",
        "src/Taint.vue",
        sfc(
          '  <input :value="parsed.value">',
          "<script setup>\nimport { ref } from 'vue';\nconst parsed = ref({ key: '', value: '' });\n</script>\n",
        ),
      ),
    ]);
    expect(faultIds(classification)).not.toContain("fault-det-vue-template-ref-value");
  });

  test("trifft nicht bei einem Vue-2-Ziel", () => {
    const classification = classify(
      vueRun({
        versions: { from: "3", to: "2" },
        objective: {
          source: { name: "vue", version: "3.4.0" },
          target: { name: "vue", version: "2.7.16" },
        },
        ...assertionDetail("expected 1, received 0"),
      }),
      [
        artifact(
          "model",
          "src/Counter.vue",
          sfc(
            "  <span>{{ items.value.length }}</span>",
            "<script setup>\nimport { ref } from 'vue';\nconst items = ref([]);\n</script>\n",
          ),
        ),
      ],
    );
    expect(faultIds(classification)).not.toContain("fault-det-vue-template-ref-value");
  });
});
