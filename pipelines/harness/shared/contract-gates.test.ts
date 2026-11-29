import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  c4ContractPreserved,
  droppedSlots,
  extractDeclaredInterface,
  extractOracleLiterals,
  extractTestPropUsage,
  forbiddenCasts,
  nonOracleText,
  normalizePropName,
  sourceLiteralCovered,
  vueSlotKeys,
  type C4Options,
} from "../portierung/contract-gates.js";
import { Logger } from "./io.js";

const vueSfc = `<script setup lang="ts">
import { computed } from 'vue'
interface Props {
  page: number
  count: number
  username?: string
}
const props = withDefaults(defineProps<Props>(), { username: '' })
const emit = defineEmits<{
  (e: 'page-change', index: number): void
  (e: 'remove-comment'): void
}>()
</script>
<template><div @click="emit('page-change', 1)" /></template>`;

test("Vue-Schnittstelle: Props aus referenziertem Interface und Events aus Call-Signaturen", () => {
  const declared = extractDeclaredInterface("vue", vueSfc);
  assert.deepEqual(declared.props.sort(), ["count", "page", "username"]);
  assert.deepEqual(declared.emits.sort(), ["page-change", "remove-comment"]);
});

test("Vue-Schnittstelle: Objekt-Form von defineProps und Array-Form von defineEmits", () => {
  const code = `defineProps({ modelValue: String, items: { type: Array, required: true } })
defineEmits(['update:modelValue', 'select'])`;
  const declared = extractDeclaredInterface("vue", code);
  assert.deepEqual(declared.props.sort(), ["items", "modelValue"]);
  assert.deepEqual(declared.emits.sort(), ["select", "update:modelValue"]);
});

test("React-Schnittstelle: Props-Interface und destrukturierte Parameter", () => {
  const code = `interface AppLinkProps { name: string; params?: Record<string, string>; onSelect?: () => void }
export default function AppLink({ name, params = {}, onSelect, ...rest }: AppLinkProps) { return null }`;
  const declared = extractDeclaredInterface("react", code);
  assert.deepEqual(declared.props.sort(), ["name", "onSelect", "params"]);
  assert.deepEqual(declared.emits, ["onSelect"]);
});

test("Prop-Verwendung: JSX-Attribute, Spread-Literale und aufgelöste Spread-Konstanten", () => {
  const code = `const base = { count: 15, page: 1 }
render(<AppPagination {...base} onPageChange={fn} data-testid="p" disabled />)
render(<AppPagination {...{ page: 3, totalPages: 5 }} />)`;
  const usage = extractTestPropUsage(code, ["AppPagination"]);
  assert.deepEqual(usage.props, [
    "count",
    "data-testid",
    "disabled",
    "onPageChange",
    "page",
    "totalPages",
  ]);
  assert.deepEqual(usage.notes, []);
});

test("Prop-Verwendung: Vue-Test-Utils-/Testing-Library-Aufrufe mit props-Objekt", () => {
  const code = `render(AppPagination, renderOptions({ props: { page: 1, count: 15, onPageChange } }))
mount(AppPagination, { props: { 'page': 2 }, global: { stubs: {} } })
const wrapper = mount(AppPagination, { attrs: { class: 'x' } })`;
  const usage = extractTestPropUsage(code, ["AppPagination"]);
  assert.deepEqual(usage.props, ["class", "count", "onPageChange", "page"]);
});

test("Prop-Verwendung: nicht auflösbarer Spread wird protokolliert statt verschluckt", () => {
  const usage = extractTestPropUsage(`render(<Comp {...(options.props as any)} />)`, ["Comp"]);
  assert.deepEqual(usage.props, []);
  assert.equal(usage.notes.length, 1);
});

test("Normalisierung: Vue-Template-Attribute auf camelCase und Events auf on<Event>", () => {
  assert.equal(normalizePropName(":page-count"), "pageCount");
  assert.equal(normalizePropName("@page-change"), "onPageChange");
  assert.equal(normalizePropName("v-on:remove-comment.once"), "onRemoveComment");
  assert.equal(normalizePropName("v-if"), null);
  assert.equal(normalizePropName("onPageChange"), "onPageChange");
});

test("Cast-Verbot erkennt as any, as unknown as und ts-Direktiven, ignoriert Strings", () => {
  const code = `const a = x as any
const b = y as unknown as Foo
// @ts-expect-error
const c = 'as any in a string'`;
  const hits = forbiddenCasts(code);
  assert.deepEqual(
    hits.map((h) => h.replace(/^Zeile \d+: /, "")),
    ["as any", "as unknown as", "@ts-expect-error"],
  );
  assert.ok(hits[0].startsWith("Zeile 1:"));
});

test("Orakel-Literale: nur Strings in expect-Ketten, Queries und Selektoren", () => {
  const code = `const label = 'not an oracle'
expect(getByRole('link', { name: 'Go to page 2' })).toHaveClass('active')
expect(container.querySelector('.mod-options')).toBeNull()
screen.getByText(/delete comment/i)
const x = wrapper.find('.card-text')`;
  const literals = extractOracleLiterals(code);
  assert.deepEqual(
    literals.map((l) => `${l.call}:${l.kind}:${l.value}`),
    [
      "expect:string:link",
      "expect:string:Go to page 2",
      "toHaveClass:string:active",
      "expect:string:.mod-options",
      "getByText:regex:delete comment",
      "find:string:.card-text",
    ],
  );
});

test("Testcode ohne Orakel-Argumente behält eigene Marker, blendet Assertions-Literale aus", () => {
  const code = `const W = () => <div data-testid="watch-indicator" />
expect(container.querySelector('[data-testid="watch-indicator"]')).toHaveAttribute('data-fired', 'true')`;
  const text = nonOracleText(code);
  assert.ok(text.includes('data-testid="watch-indicator"'));
  assert.ok(!text.includes("data-fired"));
  assert.equal(text.length, code.length);
});

test("Surrogatpaare in Strings verschieben keine Positionen (Props und Literale bleiben korrekt)", () => {
  const code = `const wrapper = mount(Comp, { props: { title: 'p1 is 🏅 away', ops: true } })
expect(wrapper.text()).toBe('p1 is 1000km away🏅p2 is 2000km away')`;
  const usage = extractTestPropUsage(code, ["Comp"]);
  assert.deepEqual(usage.props, ["ops", "title"]);
  const literals = extractOracleLiterals(code).map((l) => l.value);
  assert.deepEqual(literals, ["p1 is 1000km away🏅p2 is 2000km away"]);
});

test("Escape-Sequenzen in Literalen bleiben roh erhalten, nur Anführungszeichen werden entkommen", () => {
  const literals = extractOracleLiterals(`expect(v).toBe('line one\\nline two')
expect(w).toBe('it\\'s')`).map((l) => l.value);
  assert.deepEqual(literals, ["line one\\nline two", "it's"]);
});

test("Prop-Verwendung in Template-Strings: Wörter in Attributwerten sind keine Attribute", () => {
  const code =
    'mount({ template: `<IdentifierMasthead\n  aria-label="Agency identifier"\n  className="x y">Test Agency</IdentifierMasthead>` })';
  assert.deepEqual(extractTestPropUsage(code, ["IdentifierMasthead"]).props, [
    "aria-label",
    "className",
  ]);
});

test("Prop-Verwendung: Doppelpunkt vor Funktionswert gehört nicht zum Prop-Namen", () => {
  const code = [
    "mount(Comp, { props: {",
    "  setValue: (value: string) => value,",
    "  'onUpdate:modelValue': (v: string) => v,",
    "  onChange: vi.fn(),",
    "} });",
  ].join("\n");
  const usage = extractTestPropUsage(code, ["Comp"]);
  assert.deepEqual(usage.props, ["onChange", "onUpdateModelValue", "setValue"]);
});

test("Quell-Literale: React-DOM-Propname gilt als abgedeckt, wenn der Port das HTML-Attribut prüft", () => {
  assert.equal(sourceLiteralCovered("autoComplete", ["autocomplete", "off"]), true);
  assert.equal(sourceLiteralCovered("autoComplete", ["autocompleted"]), false);
  assert.equal(sourceLiteralCovered("dataFoo", ["datafoo"]), false);
  assert.equal(sourceLiteralCovered("a b", ["a", "b"]), true);
});

test("Prop-Verwendung: propsData zählt nur mit Anforderung als gesetzte Props", () => {
  const code =
    "shallowMount(Comp, { propsData: { options: { prefix: 'x' }, position: 'topright' } })";
  const plain = extractTestPropUsage(code, ["Comp"]);
  assert.deepEqual(plain.props, []);
  assert.deepEqual(plain.notes, ["`shallowMount(Comp, …)` ohne erkennbare props-Angabe"]);
  const optIn = extractTestPropUsage(code, ["Comp"], { propsData: true });
  assert.deepEqual(optIn.props, ["options", "position"]);
  assert.deepEqual(optIn.notes, []);
});

// Belegfall vue-leaflet LControlAttribution (vue→react): Props über einen importierten Bezeichner
// deklariert, Quelltest setzt sie über `propsData`.
const C4_ENTRY_REL = "src/components/LControlAttribution.vue";
const C4_ENTRY = `<script lang="ts">
import { defineComponent } from "vue";
import { controlAttributionProps } from "@src/functions/controlAttribution";
export default defineComponent({
  name: "LControlAttribution",
  props: controlAttributionProps,
  setup(props, context) {
    context.emit("ready", props);
    return {};
  },
  render() { return null; },
});
</script>`;
const C4_SOURCE = `import { shallowMount } from "@vue/test-utils";
import LControlAttribution from "@src/components/LControlAttribution.vue";
it("uses the prefix supplied through options", () => {
  const wrapper = shallowMount(LControlAttribution, {
    propsData: { options: { prefix: "Hello there" }, position: "topright" },
  });
  const [control] = wrapper.emitted("ready")![0] as any[];
  expect(control.options.prefix).to.equal("Hello there");
});
`;
const c4Port = (props: string) => `import { render } from "@testing-library/react";
import LControlAttribution from "@src/components/LControlAttribution";
it("uses the prefix supplied through options", () => {
  let control: { options: { prefix: string } } | undefined;
  render(<LControlAttribution ${props}onReady={(ready: typeof control) => { control = ready; }} />);
  expect(control!.options.prefix).toBe("Hello there");
});
`;

function c4For(port: string, options?: C4Options) {
  const scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "c4-propsdata-"));
  try {
    const rel = "tests/LControlAttribution.synth.test.ts";
    const target = "tests/LControlAttribution.synth.test.tsx";
    fs.mkdirSync(path.join(scaffold, "tests"), { recursive: true });
    fs.writeFileSync(path.join(scaffold, target), port);
    const ctx = {
      sourceFw: "vue",
      targetFw: "react",
      scaffold,
      entryRel: C4_ENTRY_REL,
      entryInfo: { symbol: "LControlAttribution" },
      aliases: [{ prefix: "@src/", target: "src" }],
      isTestRel: () => true,
      isComponentFile: () => true,
      closureBundle: [{ rel: C4_ENTRY_REL, content: C4_ENTRY }],
      testsBundle: [{ rel, content: C4_SOURCE }],
    } as any;
    const ports = [{ rel, target, content: C4_SOURCE }];
    const logger = Object.assign(new Logger(), { log: () => undefined });
    return options
      ? c4ContractPreserved(ctx, logger, ports, options)
      : c4ContractPreserved(ctx, logger, ports);
  } finally {
    fs.rmSync(scaffold, { recursive: true, force: true });
  }
}

const propsOf = (result: ReturnType<typeof c4For>) => ({
  source: result.sourceTestProps,
  unknown: result.unknownProps,
  dropped: result.droppedProps,
});

test("C4 ohne Anforderung: propsData bleibt unerkannt, erhaltene Props gelten als unbekannt", () => {
  const kept = c4For(c4Port('options={{ prefix: "Hello there" }} position="topright" '));
  assert.deepEqual(kept.declared.props, []);
  assert.deepEqual(propsOf(kept), { source: [], unknown: ["options", "position"], dropped: [] });
  assert.equal(kept.ok, false);
  const dropped = c4For(c4Port(""));
  assert.deepEqual(propsOf(dropped), { source: [], unknown: [], dropped: [] });
  assert.equal(dropped.ok, true);
});

test("C4 mit propsData-Anforderung: im Quelltest gesetzte Props sind im Port erlaubt und gefordert", () => {
  const optIn = { propsData: true };
  const kept = c4For(c4Port('options={{ prefix: "Hello there" }} position="topright" '), optIn);
  assert.deepEqual(propsOf(kept), { source: ["options", "position"], unknown: [], dropped: [] });
  assert.equal(kept.ok, true);

  const dropped = c4For(c4Port(""), optIn);
  assert.equal(dropped.ok, false);
  assert.deepEqual(dropped.droppedProps, ["options", "position"]);

  const invented = c4For(c4Port('options={{}} position="topright" title="x" '), optIn);
  assert.deepEqual(invented.unknownProps, ["title"]);
});

test("Prop-Verwendung: setProps am Mount-Wrapper zählt nur mit Anforderung", () => {
  const code = [
    "const wrapper = mount(Comp, { props: { a: 1 } })",
    "await wrapper.setProps({ src: './x.mp3', 'canv-width': 2 })",
    "await other.setProps({ fremd: 1 })",
  ].join("\n");
  assert.deepEqual(extractTestPropUsage(code, ["Comp"]).props, ["a"]);
  assert.deepEqual(extractTestPropUsage(code, ["Comp"], { setProps: true }).props, [
    "a",
    "canvWidth",
    "src",
  ]);
  // Mountet die Datei auch andere Komponenten, ist nicht entscheidbar, wessen Props gesetzt werden.
  const gemischt = `${code}\nconst host = mount(Host)\nawait host.setProps({ b: 1 })`;
  assert.deepEqual(extractTestPropUsage(gemischt, ["Comp"], { setProps: true }).props, ["a"]);
  const helfer = [
    "const factory = (props = {}) => mount(Comp, { props })",
    "const wrapper = factory()",
    "await wrapper.setProps({ src: 'a' })",
  ].join("\n");
  assert.deepEqual(extractTestPropUsage(helfer, ["Comp"], { setProps: true }).props, ["src"]);
});

// Belegfall vue-audio-visual AVWaveform (vue→react): Props über `defineProps(makeWaveformProps())`
// deklariert (statisch nicht lesbar), der Quelltest setzt `src` nur über `setProps`. Ohne
// Anforderung galt `src` im Port als unbekannte Prop („erlaubt: audioControls“), der Port ließ sie
// daraufhin weg.
const AV_ENTRY_REL = "src/components/AVWaveform.vue";
const AV_ENTRY = `<script setup lang="ts">
import { ref } from 'vue'
import { makeWaveformProps } from '@/composables/useProps'
const props = defineProps(makeWaveformProps())
const player = ref(null)
</script>
<template>
  <audio ref="player" :controls="props.audioControls" :src="props.src" />
</template>`;
const AV_SOURCE = `import { mount } from '@vue/test-utils'
import AVWaveform from '@/components/AVWaveform.vue'
it('updates the audio controls attribute when the prop changes', async () => {
  const wrapper = mount(AVWaveform, { props: { audioControls: false } })
  await wrapper.setProps({ audioControls: true })
  expect(wrapper.get('audio').attributes('controls')).toBe('')
})
it('updates the audio source attribute when the prop changes', async () => {
  const wrapper = mount(AVWaveform)
  await wrapper.setProps({ src: './updated-sound.mp3' })
  expect(wrapper.get('audio').attributes('src')).toBe('./updated-sound.mp3')
})
`;
const avPort = (second: string) => `import { act, render } from '@testing-library/react'
import AVWaveform from '@/components/AVWaveform'
it('updates the audio controls attribute when the prop changes', async () => {
  const { container, rerender } = render(<AVWaveform audioControls={false} />)
  await act(async () => {
    rerender(<AVWaveform audioControls={true} />)
  })
  expect(container.querySelector('audio')?.getAttribute('controls')).toBe('')
})
it('updates the audio source attribute when the prop changes', async () => {
  const { container, rerender } = render(<AVWaveform />)
  await act(async () => {
    rerender(${second})
  })
  expect(container.querySelector('audio')?.getAttribute('src')).toBe('./updated-sound.mp3')
})
`;
const AV_REFERENZ_SOURCE = `import { mount } from '@vue/test-utils'
import AVWaveform from '@/components/AVWaveform.vue'
it('set properties', () => {
  const wrapper = mount(AVWaveform, { attrs: { title: 'x' } })
  expect(wrapper.get('audio').attributes('src')).toBe('./sound.mp3')
})
`;
const AV_REFERENZ_ZIEL = `import { render } from '@testing-library/react'
import AVWaveform from '@/components/AVWaveform'
it('set properties', () => {
  const { container } = render(<AVWaveform src="./sound.mp3" canvWidth={200} />)
  expect(container.querySelector('audio')).toHaveAttribute('src', './sound.mp3')
})
`;

function c4Av(port: string, options?: C4Options) {
  const scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "c4-setprops-"));
  try {
    const dir = "src/components/__tests__";
    const rel = `${dir}/AVWaveform.synth.spec.ts`;
    const target = `${dir}/AVWaveform.synth.spec.tsx`;
    const referenz = `${dir}/AVWaveform.spec.ts`;
    fs.mkdirSync(path.join(scaffold, dir), { recursive: true });
    fs.writeFileSync(path.join(scaffold, target), port);
    fs.writeFileSync(path.join(scaffold, `${dir}/AVWaveform.spec.tsx`), AV_REFERENZ_ZIEL);
    const ctx = {
      sourceFw: "vue",
      targetFw: "react",
      scaffold,
      entryRel: AV_ENTRY_REL,
      entryInfo: { symbol: "AVWaveform" },
      aliases: [{ prefix: "@/", target: "src" }],
      isTestRel: (file: string) => file.includes("__tests__"),
      isComponentFile: (file: string) => file.endsWith(".vue"),
      targetTestRel: (file: string) => `${file}x`,
      closureBundle: [{ rel: AV_ENTRY_REL, content: AV_ENTRY }],
      testsBundle: [
        { rel: referenz, content: AV_REFERENZ_SOURCE },
        { rel, content: AV_SOURCE },
      ],
      specBundle: [
        { rel: referenz, content: AV_REFERENZ_SOURCE },
        { rel, content: AV_SOURCE },
      ],
      helperBundle: [],
    } as any;
    const ports = [{ rel, target, content: AV_SOURCE }];
    const logger = Object.assign(new Logger(), { log: () => undefined });
    return c4ContractPreserved(ctx, logger, ports, options);
  } finally {
    fs.rmSync(scaffold, { recursive: true, force: true });
  }
}

test("C4 ohne setProps-Anforderung (Belegfall AVWaveform): per setProps gesetzte Prop gilt im Port als unbekannt", () => {
  const options = { propsData: true, slots: true };
  const kept = c4Av(avPort('<AVWaveform src="./updated-sound.mp3" />'), options);
  assert.deepEqual(kept.declared.props, []);
  assert.deepEqual(propsOf(kept), { source: ["audioControls"], unknown: ["src"], dropped: [] });
  assert.equal(kept.ok, false);
  // Der Port aus Durchlauf 3 lässt `src` weg und besteht damit das Gate.
  const dropped = c4Av(avPort("<AVWaveform />"), options);
  assert.deepEqual(propsOf(dropped), { source: ["audioControls"], unknown: [], dropped: [] });
  assert.equal(dropped.ok, true);
});

test("C4 mit setProps-Anforderung (Belegfall AVWaveform): Prop ist bekannt und darf nicht entfallen", () => {
  const options = { propsData: true, slots: true, setProps: true };
  const kept = c4Av(avPort('<AVWaveform src="./updated-sound.mp3" />'), options);
  assert.deepEqual(propsOf(kept), {
    source: ["audioControls", "src"],
    unknown: [],
    dropped: [],
  });
  assert.equal(kept.ok, true);

  const dropped = c4Av(avPort("<AVWaveform />"), options);
  assert.deepEqual(dropped.unknownProps, []);
  assert.deepEqual(dropped.droppedProps, ["src"]);
  assert.equal(dropped.ok, false);

  // Props, die nur ein Referenzport im Ziel setzt, gelten als bekannt; erfundene nicht.
  const referenz = c4Av(avPort('<AVWaveform src="./updated-sound.mp3" canvWidth={1} />'), options);
  assert.deepEqual(referenz.unknownProps, []);
  const invented = c4Av(avPort('<AVWaveform src="./updated-sound.mp3" volume={1} />'), options);
  assert.deepEqual(invented.unknownProps, ["volume"]);
});

const slotSide = (code: string, names = ["FAlert"]) => ({ code, names });
const vueSlotSource = (options: string, title = "setzt den Slot") =>
  `it('${title}', () => {\n  const wrapper = mount(FAlert, ${options});\n  expect(wrapper.text()).toBe('x');\n});\n`;
const reactSlotPort = (jsx: string, title = "setzt den Slot") =>
  `it('${title}', () => {\n  const { container } = render(${jsx});\n  expect(container.textContent).toBe('x');\n});\n`;
const dropsVueToReact = (
  source: string,
  ported: string,
  references: Parameters<typeof droppedSlots>[0]["references"] = [],
) =>
  droppedSlots({
    sourceFw: "vue",
    targetFw: "react",
    source: slotSide(source),
    ported: slotSide(ported),
    references,
  });

test("vueSlotKeys liest slots und scopedSlots der Mount-Optionen des fokalen Symbols", () => {
  const code = [
    "mount(FAlert, { props: { slots: { no: 1 } }, slots: { default: 'a', 'after-page': 'b' } });",
    "shallowMount(FAlert, { scopedSlots: { item: '<p />' } });",
    "mount(Other, { slots: { other: 'x' } });",
    "// mount(FAlert, { slots: { comment: 'x' } })",
  ].join("\n");
  assert.deepEqual(vueSlotKeys(code, ["FAlert"]), ["default", "after-page", "item"]);
  assert.deepEqual(vueSlotKeys(code, []), []);
});

test("Slots Vue → React: fehlendes Gegenstück im gleichnamigen Test ist ein Treffer", () => {
  const source = vueSlotSource("{ props: { description: 'p' }, slots: { description: 's' } }");
  assert.deepEqual(dropsVueToReact(source, reactSlotPort('<FAlert description="p" />')), [
    { title: "setzt den Slot", slot: "description" },
  ]);
  const defaultSlot = vueSlotSource("{ slots: { default: 'x' } }");
  assert.deepEqual(dropsVueToReact(defaultSlot, reactSlotPort("<FAlert />")), [
    { title: "setzt den Slot", slot: "default" },
  ]);
});

test("Slots Vue → React: children, Prop mit Slot-Namen oder Vorbild der Referenzports genügen", () => {
  const named = vueSlotSource("{ slots: { action: 'x' } }");
  for (const jsx of [
    '<FAlert action="x" />',
    "<FAlert renderAction={() => 'x'} />",
    "<FAlert actionSlot={<b>x</b>} />",
  ])
    assert.deepEqual(dropsVueToReact(named, reactSlotPort(jsx)), [], jsx);
  const defaultSlot = vueSlotSource("{ slots: { default: 'x' } }");
  assert.deepEqual(dropsVueToReact(defaultSlot, reactSlotPort("<FAlert>x</FAlert>")), []);
  assert.deepEqual(dropsVueToReact(defaultSlot, reactSlotPort('<FAlert children="x" />')), []);

  const dashed = vueSlotSource("{ slots: { 'after-page': 'x' } }");
  const asChildren = reactSlotPort("<FAlert>{() => 'x'}</FAlert>");
  assert.deepEqual(dropsVueToReact(dashed, asChildren), [
    { title: "setzt den Slot", slot: "after-page" },
  ]);
  const reference = [
    {
      source: slotSide("mount(FAlert, { slots: { 'after-page': 'A' } })"),
      ported: slotSide("render(<FAlert>{() => 'A'}</FAlert>)"),
    },
  ];
  assert.deepEqual(dropsVueToReact(dashed, asChildren, reference), []);
  const extraProp = [
    {
      source: slotSide("mount(FAlert, { slots: { 'after-page': 'A' } })"),
      ported: slotSide("render(<FAlert footer={'A'} />)"),
    },
  ];
  assert.deepEqual(dropsVueToReact(dashed, reactSlotPort("<FAlert footer='x' />"), extraProp), []);
  assert.equal(dropsVueToReact(dashed, reactSlotPort("<FAlert footer='x' />")).length, 1);
});

test("Slots: nicht entscheidbare Fälle bleiben ohne Treffer", () => {
  const source = vueSlotSource("{ slots: { action: 'x' } }");
  assert.deepEqual(dropsVueToReact(source, reactSlotPort("<FAlert />", "anderer Titel")), []);
  assert.deepEqual(dropsVueToReact(source, reactSlotPort("<Wrapped />")), []);
  assert.deepEqual(dropsVueToReact(source, reactSlotPort("<FAlert {...props} />")), []);
  assert.deepEqual(dropsVueToReact(source + source, reactSlotPort("<FAlert />")), []);
  assert.deepEqual(
    dropsVueToReact(vueSlotSource("{ props: { a: 1 } }"), reactSlotPort("<FAlert />")),
    [],
  );
});

test("Slots React → Vue: children des Quelltests brauchen slots, h-Kinder oder Template-Kinder", () => {
  const source = reactSlotPort("<FAlert type='info'>x</FAlert>");
  const check = (port: string) =>
    droppedSlots({
      sourceFw: "react",
      targetFw: "vue",
      source: slotSide(source),
      ported: slotSide(`it('setzt den Slot', () => {\n  ${port}\n});\n`),
    });
  assert.deepEqual(check("const w = mount(FAlert, { props: { type: 'info' } });"), [
    { title: "setzt den Slot", slot: "default" },
  ]);
  for (const port of [
    "const w = mount(FAlert, { props: { type: 'info' }, slots: { default: 'x' } });",
    "const w = mount(() => h(FAlert, { type: 'info' }, () => 'x'));",
    "const w = mount({ components: { FAlert }, template: '<FAlert type=\"info\">x</FAlert>' });",
  ])
    assert.deepEqual(check(port), [], port);
  const ohneKinder = droppedSlots({
    sourceFw: "react",
    targetFw: "vue",
    source: slotSide(reactSlotPort("<FAlert type='info' />")),
    ported: slotSide("it('setzt den Slot', () => { mount(FAlert); });"),
  });
  assert.deepEqual(ohneKinder, []);
});

test("Slots React → Vue: der Slot darf im aufgerufenen Mount-Helfer der Datei stehen", () => {
  const source = reactSlotPort("<FAlert type='info'>x</FAlert>");
  const check = (helfer: string) =>
    droppedSlots({
      sourceFw: "react",
      targetFw: "vue",
      source: slotSide(source),
      ported: slotSide(
        `${helfer}\nit('setzt den Slot', () => {\n  const w = mountAlert({ type: 'info' });\n  expect(FAlert).toBeDefined();\n});\n`,
      ),
    });
  assert.deepEqual(
    check(
      "const mountAlert = (props: object) =>\n  mount(defineComponent({ setup: () => () => h(FAlert, props, { default: () => 'x' }) }));",
    ),
    [],
  );
  assert.deepEqual(
    check(
      "function mountAlert(props: object) {\n  return mount(FAlert, { props, slots: { default: 'x' } });\n}",
    ),
    [],
  );
  assert.deepEqual(check("const mountAlert = (props: object) =>\n  mount(FAlert, { props });"), [
    { title: "setzt den Slot", slot: "default" },
  ]);
  assert.deepEqual(
    check(
      "const andere = () =>\n  mount(FAlert, { slots: { default: 'x' } });\nconst mountAlert = (props: object) =>\n  mount(FAlert, { props });",
    ),
    [{ title: "setzt den Slot", slot: "default" }],
  );
});

test("Props: h(C, null, Slots) setzt keine Props, verschachteltes props ist ein Prop-Wert", () => {
  assert.deepEqual(
    extractTestPropUsage("h(Provider, null, { default: () => [x] });", ["Provider"]).props,
    [],
  );
  assert.deepEqual(
    extractTestPropUsage("h(Provider, undefined, { default: () => [x] });", ["Provider"]).props,
    [],
  );
  assert.deepEqual(extractTestPropUsage("h(Provider, { a: 1 }, () => x);", ["Provider"]).props, [
    "a",
  ]);
  const verschachtelt =
    "mount(RadioGroup, { props: { options, props: { label: 'n', value: 'id', disabled: 'off' } }, attrs: { title: 't' } });";
  assert.deepEqual(extractTestPropUsage(verschachtelt, ["RadioGroup"]).props, [
    "options",
    "props",
    "title",
  ]);
});

function c4Slots(port: string, options?: C4Options) {
  const scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "c4-slots-"));
  try {
    const rel = "tests/FAlert.synth.spec.ts";
    const target = "tests/FAlert.synth.spec.tsx";
    const entryRel = "src/alert.tsx";
    const source =
      "import FAlert from '../src/alert';\n" +
      vueSlotSource("{ props: { description: 'p' }, slots: { description: 's' } }");
    fs.mkdirSync(path.join(scaffold, "tests"), { recursive: true });
    fs.writeFileSync(path.join(scaffold, target), "import FAlert from '../src/alert';\n" + port);
    const ctx = {
      sourceFw: "vue",
      targetFw: "react",
      scaffold,
      entryRel,
      entryInfo: { symbol: "FAlert" },
      aliases: [],
      isTestRel: () => true,
      isComponentFile: () => false,
      closureBundle: [{ rel: entryRel, content: "export default defineComponent({})" }],
      testsBundle: [],
      specBundle: [],
      helperBundle: [],
      targetTestRel: (value: string) => value,
      srcToTarget: (value: string) => value,
    } as any;
    const ports = [{ rel, target, content: source }];
    const logger = Object.assign(new Logger(), { log: () => undefined });
    return options
      ? c4ContractPreserved(ctx, logger, ports, options)
      : c4ContractPreserved(ctx, logger, ports);
  } finally {
    fs.rmSync(scaffold, { recursive: true, force: true });
  }
}

test("C4: fehlender Slot verletzt das Gate nur mit Anforderung", () => {
  const port = reactSlotPort('<FAlert description="p" />');
  const plain = c4Slots(port);
  assert.equal(plain.droppedSlots, undefined);
  assert.equal(
    plain.violations.some((violation) => violation.includes("Slot")),
    false,
  );
  assert.equal(c4Slots(port, { propsData: true }).droppedSlots, undefined);

  const optIn = c4Slots(port, { slots: true });
  assert.deepEqual(optIn.droppedSlots, [
    "'description' (tests/FAlert.synth.spec.tsx, Test „setzt den Slot“)",
  ]);
  assert.equal(optIn.ok, false);
  assert.ok(
    optIn.violations.some(
      (violation) =>
        violation.startsWith("Im Quelltest gesetzter Slot fehlt im Port: 'description'") &&
        violation.includes("`kein-vorbild-slot`"),
    ),
  );

  const kept = c4Slots(reactSlotPort('<FAlert description="p" descriptionSlot="s" />'), {
    slots: true,
  });
  assert.deepEqual(kept.droppedSlots, []);
});
