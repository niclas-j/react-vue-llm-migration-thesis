import { describe, expect, test } from "vitest";
import type { BundleContext } from "../shared/bundle.js";
import {
  emitsUnresolved,
  emittedEvents,
  gapPflicht,
  interfaceGaps,
  providerPflicht,
  wrappingProviders,
} from "./synth-vertrag.js";

const ENTRY_REL = "src/UCollapse.vue";
const ENTRY = `<script setup lang="ts">
defineProps<{ title: string; duration?: number }>()
const open = defineModel<boolean>('open')
const emit = defineEmits<{ (e: 'toggle-done'): void }>()
</script>
<template><div><slot name="title" /><slot /></div></template>
`;

function ctxOf(entry = ENTRY, sourceFw = "vue"): BundleContext {
  return {
    sourceFw,
    targetFw: sourceFw === "vue" ? "react" : "vue",
    entryRel: ENTRY_REL,
    entryInfo: { symbol: "UCollapse" },
    aliases: [],
    closureBundle: [{ rel: ENTRY_REL, content: entry }],
    isComponentFile: () => true,
  } as unknown as BundleContext;
}

const SOURCE = [
  "import { mount } from '@vue/test-utils'",
  "import UCollapse from './UCollapse.vue'",
  "it('meldet den neuen Zustand', async () => {",
  "  const wrapper = mount(UCollapse, { props: { title: 'History' } })",
  "  await wrapper.find('input').setValue(true)",
  "  expect(wrapper.emitted('update:open')).toEqual([[true]])",
  "})",
  "it('meldet das Ende', async () => {",
  "  const wrapper = mount(UCollapse)",
  "  expect(wrapper.emitted()['toggle-done']).toHaveLength(1)",
  "  expect(wrapper.emitted().click).toBeUndefined()",
  "})",
  "it('zeigt Fußzeile und Inhalt', () => {",
  "  const wrapper = mount(UCollapse, { slots: { default: 'Inhalt', footer: 'Fuß' } })",
  "  expect(wrapper.text()).toContain('Fuß')",
  "})",
  "it('fragt ein Kind', () => {",
  "  const wrapper = mount(UCollapse)",
  "  expect(wrapper.findComponent(Child).emitted('picked')).toBeTruthy()",
  "  expect(other.emitted('foreign')).toBeTruthy()",
  "})",
].join("\n");
const source = { rel: "src/UCollapse.synth.spec.ts", content: SOURCE, names: ["UCollapse"] };

describe("emittedEvents", () => {
  test("liest die drei Formen am Mount-Wrapper, nicht an Kindern oder fremden Bezeichnern", () => {
    const code = [
      "w.emitted('a'); w.emitted().b; w.emitted()['c-d']; w.emitted()!.e;",
      "w.findComponent(X).emitted('kind'); other.emitted('fremd');",
      "expect(w.emitted()).toHaveProperty('f'); w.emitted(name);",
    ].join("\n");
    expect(emittedEvents(code, new Set(["w"]))).toEqual(["a", "b", "c-d", "e"]);
    expect(emittedEvents(code, new Set())).toEqual([]);
  });
});

describe("emitsUnresolved", () => {
  test("Namenslisten und Typ-Deklarationen sind lesbar, Konstanten und Spreads nicht", () => {
    expect(emitsUnresolved("export default { emits: ['a', \"b\"] }")).toBe(false);
    expect(emitsUnresolved("const emit = defineEmits<{ (e: 'a'): void }>()")).toBe(false);
    expect(emitsUnresolved("const emit = defineEmits(['a'])")).toBe(false);
    expect(emitsUnresolved("export default { emits: { a: null, b: (v) => true } }")).toBe(false);
    expect(emitsUnresolved("export default { emits: [CLOSE_EVENT] }")).toBe(true);
    expect(emitsUnresolved("export default { emits: alertEmits }")).toBe(true);
    expect(emitsUnresolved("export default { emits: ['a', ...base] }")).toBe(true);
    expect(emitsUnresolved("const emit = defineEmits(sharedEmits)")).toBe(true);
    expect(emitsUnresolved("// emits: [X]\nexport default {}")).toBe(false);
  });
});

describe("interfaceGaps (Vue-Quelle)", () => {
  test("Ereignis und benannter Slot ohne Vorbild; deklarierte, native und Default-Elemente nicht", () => {
    expect(interfaceGaps(ctxOf(), source, [])).toEqual([
      { title: "meldet den neuen Zustand", element: "update:open", kind: "ereignis" },
      { title: "zeigt Fußzeile und Inhalt", element: "footer", kind: "slot" },
    ]);
    expect(gapPflicht(interfaceGaps(ctxOf(), source, []))).toEqual([
      {
        title: "meldet den neuen Zustand",
        reason: "kein-vorbild-ereignis",
        anlass: "Ereignis `update:open` ohne Vorbild",
      },
      {
        title: "zeigt Fußzeile und Inhalt",
        reason: "kein-vorbild-slot",
        anlass: "Slot `footer` ohne Vorbild",
      },
    ]);
  });

  test("Vorbild im Quelltest eines Referenzports oder als Callback im Referenzport", () => {
    const inSource = [
      { source: "expect(w.emitted('update:open')).toBeTruthy()", ported: "" },
      { source: "mount(C, { slots: { footer: 'x' } })", ported: "" },
    ];
    expect(interfaceGaps(ctxOf(), source, inSource)).toEqual([]);
    const inPort = [{ source: "", ported: "render(<UCollapse onUpdateOpen={spy} />)" }];
    expect(interfaceGaps(ctxOf(), source, inPort).map((gap) => gap.element)).toEqual(["footer"]);
    const other = [{ source: "w.emitted('update:opened'); const footers = 1", ported: "" }];
    expect(interfaceGaps(ctxOf(), source, other)).toHaveLength(2);
  });

  test("Vorbild über die deklarierte Schnittstelle mit der Normalisierung von C4", () => {
    const declared = ENTRY.replace(
      "(e: 'toggle-done'): void",
      "(e: 'toggle-done'): void; (e: 'update:open', v: boolean): void",
    ).replace("duration?: number", "duration?: number; footer?: string");
    expect(interfaceGaps(ctxOf(declared), source, [])).toEqual([]);
  });

  test("nicht lesbare emits-Deklaration: keine Ereignislücke; React-Quelle: keine Lücken", () => {
    const open = "export default defineComponent({ emits: [CLOSE_EVENT], setup() {} })";
    expect(interfaceGaps(ctxOf(open), source, []).map((gap) => gap.kind)).toEqual(["slot"]);
    expect(interfaceGaps(ctxOf(ENTRY, "react"), source, [])).toEqual([]);
  });

  test("Tests mit mehrdeutigem Titel bleiben außen vor", () => {
    const twice = { ...source, content: `${SOURCE}\nit('meldet den neuen Zustand', () => {})` };
    expect(interfaceGaps(ctxOf(), twice, []).map((gap) => gap.element)).toEqual(["footer"]);
  });
});

describe("Provider ohne Entsprechung (React → Vue)", () => {
  const reactSource = [
    "it('zeigt die Meldung', () => {",
    "  render(",
    '    <IntlProvider locale="zh" messages={zh}>',
    '      <ManageData name="a" />',
    "    </IntlProvider>,",
    "  );",
    "});",
    "it('ohne Provider', () => { render(<ManageData name=\"b\" />); });",
    "it('ohne Props', () => { render(<ThemeProvider><ManageData /></ThemeProvider>); });",
    "it('umschließt anderes', () => {",
    '  render(<><IntlProvider locale="en"><Other /></IntlProvider><ManageData /></>);',
    "});",
  ].join("\n");
  const names = ["ManageData"];
  const port = (first: string) =>
    [
      `it('zeigt die Meldung', () => { ${first} });`,
      "it('ohne Provider', () => { mount(ManageData, { props: { name: 'b' } }); });",
      "it('ohne Props', () => { mount(ManageData); });",
      "it('umschließt anderes', () => { mount(ManageData); });",
    ].join("\n");
  const check = (ported: string, sourceFw = "react", targetFw = "vue") =>
    providerPflicht(
      sourceFw,
      targetFw,
      { content: reactSource, names },
      { content: ported, names },
    );

  test("wrappingProviders: Provider mit Props um das fokale Symbol, nie das fokale Symbol selbst", () => {
    const tests = reactSource.split("\nit(").map((part, index) => (index ? `it(${part}` : part));
    expect(tests.map((text) => wrappingProviders(text, names))).toEqual([
      ["IntlProvider"],
      [],
      [],
      [],
    ]);
    expect(
      wrappingProviders("<AuthProvider userManager={m}><AuthContext.Consumer /></AuthProvider>", [
        "AuthProvider",
      ]),
    ).toEqual([]);
  });

  test("Port mountet unmittelbar und stellt nichts bereit: Pflichtmeldung mit Ausweg", () => {
    const pflicht = check(port("mount(ManageData, { props: { name: 'a' } });"));
    expect(pflicht).toHaveLength(1);
    expect(pflicht[0]).toMatchObject({
      title: "zeigt die Meldung",
      reason: "provider-ohne-entsprechung",
    });
    expect(pflicht[0].anlass).toContain("`<IntlProvider …>`");
    expect(pflicht[0].alternative).toContain("`global: { provide | plugins }`");
  });

  test("keine Pflichtmeldung bei Bereitstellung, Wrapper, Helfer, Dateikonfiguration oder Meldung", () => {
    for (const first of [
      "mount(ManageData, { props: { name: 'a' }, global: { plugins: [i18n] } });",
      "mount(ManageData, { global: { provide: { [key]: value } } });",
      "mount(ManageData, { global: { mocks: { $t: (k) => k } } });",
      "mount(ManageData, { global });",
      "mount(ManageData, { global: globalOptions });",
      "mount(ManageData, { global: { ...shared } });",
      "mount(Wrapper, { props: { name: 'a' } });",
      "mount({ setup() { provide(key, value); return () => h(ManageData) } });",
      "renderWithIntl(ManageData, { name: 'a' });",
    ])
      expect(check(port(first)), first).toEqual([]);
    const configured = `config.global.plugins = [i18n];\n${port("mount(ManageData);")}`;
    expect(check(configured)).toEqual([]);
    const reported = port("mount(ManageData);").replace(/^.*\n/, "");
    expect(check(reported)).toEqual([]);
  });

  test("`global: { stubs }` allein ist keine Bereitstellung; andere Richtung: keine Prüfung", () => {
    expect(check(port("mount(ManageData, { global: { stubs: { A: true } } });"))).toHaveLength(1);
    expect(check(port("mount(ManageData);"), "vue", "react")).toEqual([]);
  });
});
