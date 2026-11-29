import assert from "node:assert/strict";
import { test } from "vitest";
import {
  applyTestTransforms,
  assertionInvariant,
  assertionShapes,
  assertionTexts,
  enzymePortalEvidence,
  portalEvidence,
  testAndExpectCounts,
  transformierbareTestmuster,
  STANDARD_TEST_TRANSFORMS,
  SYNTH_TEST_TRANSFORMS,
  TARGETED_TEST_TRANSFORMS,
  TEST_TRANSFORM_KINDS,
  type TestTransformContext,
  type TestTransformKind,
} from "./test-transforms.js";
import { unbestehbareTestmuster } from "./testcode-signatures.js";

const REACT_ZIEL = { sourceFw: "vue", targetFw: "react" };
const VUE_ZIEL = { sourceFw: "react", targetFw: "vue" };

test("concurrent-sequenziell entfernt .concurrent nur bei Testing Library", () => {
  const code = [
    "import { renderHook, act } from '@testing-library/react'",
    "describe('x', () => {",
    "  test.concurrent('a', async () => {",
    "    const { result } = renderHook(() => useShow())",
    "    expect(result.current.show).toBe(false)",
    "  })",
    "  it.concurrent.skip('b', () => { expect(1).toBe(1) })",
    "})",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["concurrent-sequenziell"], REACT_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "concurrent-sequenziell", count: 2 }]);
  assert.match(out.code, /\n {2}test\('a', async/);
  assert.match(out.code, /it\.skip\('b'/);
  assert.equal(out.code.includes("concurrent"), false);
  const ohneRtl = "test.concurrent('a', () => { expect(1).toBe(1) })\n";
  assert.deepEqual(
    applyTestTransforms(ohneRtl, ["concurrent-sequenziell"], REACT_ZIEL).applied,
    [],
  );
});

test("done-promise formt Callback-Tests in Promise-Tests um und beseitigt das Gate-Muster", () => {
  const code = [
    "import { render } from '@testing-library/react';",
    "it('start', (done) => {",
    "  render(<Countdown time={1000} onStart={done} />);",
    "});",
    "it('kein start', done => {",
    "  render(<Countdown time={1000} />);",
    "  setTimeout(done, 1000);",
    "});",
    "it('function', function (done) { expect(1).toBe(1); done(); });",
    "it('kontext', ({ expect }) => { expect(1).toBe(1); });",
    "",
  ].join("\n");
  assert.equal(unbestehbareTestmuster(code, "react").length, 3);
  const out = applyTestTransforms(code, ["done-promise"], REACT_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "done-promise", count: 3 }]);
  assert.deepEqual(unbestehbareTestmuster(out.code, "react"), []);
  assert.match(
    out.code,
    /it\('start', \(\) => new Promise<void>\(\(resolveTest, rejectTest\) => \{/,
  );
  assert.match(out.code, /it\('kein start', \(\) => new Promise<void>/);
  assert.match(out.code, /function \(\) \{ return new Promise<void>/);
  assert.match(out.code, /it\('kontext', \(\{ expect \}\) =>/);
  assert.deepEqual(assertionTexts(out.code), assertionTexts(code));
});

test("done-promise: done() löst auf, done(Error) verwirft, Payloads zählen nicht als Fehler", async () => {
  const code = "it('x', (done) => { queueMicrotask(() => done(arg)); });\n";
  const out = applyTestTransforms(code, ["done-promise"], REACT_ZIEL).code;
  const body = /it\('x', (\(\) => [\s\S]*)\);\n$/
    .exec(out)![1]
    .replace("<void>", "")
    .replace("?: unknown", "")
    .replace("): void =>", ") =>");
  const run = (arg: unknown) => new Function("arg", `return (${body})();`)(arg) as Promise<void>;
  await run(undefined);
  await run({ seconds: 1 });
  await assert.rejects(run(new Error("boom")), /boom/);
});

test("done-promise meidet Namenskollisionen und lässt async- und done.fail-Tests stehen", () => {
  const code = [
    "it('a', (done) => { const resolveTest = 1; expect(resolveTest).toBe(1); done(); });",
    "it('b', async (done) => { done(); });",
    "it('c', (done) => { done.fail('x'); });",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["done-promise"], REACT_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "done-promise", count: 1 }]);
  assert.match(out.code, /\(resolveTest2, rejectTest\)/);
  assert.match(out.code, /it\('b', async \(done\)/);
  assert.match(out.code, /it\('c', \(done\)/);
});

test("vue-mount-attach hängt Mounts an document.body und baut sie nach jedem Test ab", () => {
  const code = [
    "import { mount } from '@vue/test-utils';",
    "import { describe, expect, it, vi } from 'vitest';",
    "import { Button } from './Button.vue';",
    "",
    "it('render', () => {",
    "  const wrapper = mount(Button, { props: { ...defaultProps } });",
    "  expect(wrapper.get('button').element).toBeInTheDocument();",
    "});",
    "it('ohne optionen', () => {",
    "  const wrapper = mount(Button);",
    "  const opts = { props: {} };",
    "  mount(Button, opts);",
    "  expect(wrapper.element).toBeInTheDocument();",
    "});",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["vue-mount-attach"], VUE_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "vue-mount-attach", count: 3 }]);
  assert.match(out.code, /import \{ mount, enableAutoUnmount \} from '@vue\/test-utils';/);
  assert.match(out.code, /import \{ describe, expect, it, vi, afterEach \} from 'vitest';/);
  assert.match(
    out.code,
    /import \{ Button \} from '\.\/Button\.vue';\n\nenableAutoUnmount\(afterEach\);/,
  );
  assert.match(
    out.code,
    /mount\(Button, \{ props: \{ \.\.\.defaultProps \}, attachTo: document\.body \}\)/,
  );
  assert.match(out.code, /mount\(Button, \{ attachTo: document\.body \}\)/);
  assert.match(out.code, /mount\(Button, \{ \.\.\.opts, attachTo: document\.body \}\)/);
  assert.deepEqual(assertionTexts(out.code), assertionTexts(code));
});

test("vue-mount-attach greift nicht bei Vue-Quelle, vorhandenem attachTo oder ohne Dokument-Assertion", () => {
  const code = [
    "import { mount } from '@vue/test-utils';",
    "it('r', () => { expect(mount(B).element).toBeInTheDocument(); });",
    "",
  ].join("\n");
  assert.deepEqual(applyTestTransforms(code, ["vue-mount-attach"], REACT_ZIEL).applied, []);
  const attached = code.replace("mount(B)", "mount(B, { attachTo: document.body })");
  assert.deepEqual(applyTestTransforms(attached, ["vue-mount-attach"], VUE_ZIEL).applied, []);
  const ohne = code.replace("toBeInTheDocument()", "toBeTruthy()");
  assert.deepEqual(applyTestTransforms(ohne, ["vue-mount-attach"], VUE_ZIEL).applied, []);
});

test("jest-dom-eigenbau entfernt nachgebaute jest-dom-Matcher samt Typdeklaration", () => {
  const code = [
    "import { mount } from '@vue/test-utils';",
    "",
    "declare module 'vitest' {",
    "  interface Assertion {",
    "    toHaveClass(className: string): void;",
    "  }",
    "}",
    "",
    "expect.extend({",
    "  toHaveClass(received: Element, className: string) {",
    "    return { pass: received.classList.contains(className), message: () => '' };",
    "  }",
    "});",
    "",
    "it('a', () => {",
    "  expect(mount(X).element).toHaveClass('avatar size-lg');",
    "});",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["jest-dom-eigenbau"], VUE_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "jest-dom-eigenbau", count: 1 }]);
  assert.equal(out.code.includes("expect.extend"), false);
  assert.equal(out.code.includes("declare module"), false);
  assert.match(out.code, /toHaveClass\('avatar size-lg'\)/);
  assert.deepEqual(assertionTexts(out.code), assertionTexts(code));
});

test("jest-dom-eigenbau lässt fremde Matcher, gemischte Registrierungen und jest-dom-Importe stehen", () => {
  const eigen =
    "expect.extend({ toBeWithinRange(a: number) { return { pass: a > 0, message: () => '' }; } });\nit('a', () => { expect(1).toBeWithinRange(); });\n";
  assert.deepEqual(applyTestTransforms(eigen, ["jest-dom-eigenbau"], VUE_ZIEL).applied, []);
  const gemischt =
    "expect.extend({ toHaveClass() { return { pass: true, message: () => '' }; }, toBeWithinRange() { return { pass: true, message: () => '' }; } });\n";
  assert.deepEqual(applyTestTransforms(gemischt, ["jest-dom-eigenbau"], VUE_ZIEL).applied, []);
  const importiert =
    "import '@testing-library/jest-dom';\nexpect.extend({ toHaveClass() { return { pass: true, message: () => '' }; } });\n";
  assert.deepEqual(applyTestTransforms(importiert, ["jest-dom-eigenbau"], VUE_ZIEL).applied, []);
  const weitereDeklaration = [
    "declare module 'vitest' {",
    "  interface Assertion { toHaveClass(c: string): void; toBeWithinRange(): void }",
    "}",
    "expect.extend({ toHaveClass() { return { pass: true, message: () => '' }; } });",
    "",
  ].join("\n");
  const out = applyTestTransforms(weitereDeklaration, ["jest-dom-eigenbau"], VUE_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "jest-dom-eigenbau", count: 1 }]);
  assert.match(out.code, /declare module 'vitest'/);
});

test("jest-dom-eigenbau lässt den Nachbau stehen, wenn ein Subjekt undefined liefern kann", () => {
  const code = [
    "expect.extend({",
    "  toBeInTheDocument(received: unknown) {",
    "    return { pass: received instanceof Element, message: () => '' };",
    "  },",
    "});",
    "it('a', () => {",
    "  expect(getByText(wrapper, 'x').element).toBeInTheDocument();",
    "  expect(queryByText(wrapper, 'y')?.element).not.toBeInTheDocument();",
    "});",
    "",
  ].join("\n");
  assert.deepEqual(applyTestTransforms(code, ["jest-dom-eigenbau"], VUE_ZIEL).applied, []);
  const ohneOptional = code.replace("?.element", ".element");
  assert.deepEqual(applyTestTransforms(ohneOptional, ["jest-dom-eigenbau"], VUE_ZIEL).applied, [
    { kind: "jest-dom-eigenbau", count: 1 },
  ]);
});

function stabil(code: string, kind: TestTransformKind, context: TestTransformContext = VUE_ZIEL) {
  const out = applyTestTransforms(code, [kind], context);
  assert.deepEqual(testAndExpectCounts(out.code), testAndExpectCounts(code));
  assert.deepEqual(assertionShapes(out.code), assertionShapes(code));
  assert.deepEqual(applyTestTransforms(out.code, [kind], context).applied, [], "idempotent");
  return out;
}

test("vue-attach-to hängt bei Klick/Fokus/Sichtbarkeit jeden Mount ein, auch neben vorhandenem attachTo", () => {
  const code = [
    "import { mount, shallowMount } from '@vue/test-utils';",
    "import { Form } from './Form.vue';",
    "",
    "it('submit', async () => {",
    "  const wrapper = mount(Form, { props: { a: 1 } });",
    "  await wrapper.find('button').trigger('click');",
    "  expect(wrapper.emitted('submit')).toHaveLength(1);",
    "});",
    "it('fokus', () => {",
    "  const wrapper = shallowMount(Form, { attachTo: document.body });",
    "  expect(wrapper.find('input').element).toHaveFocus();",
    "});",
    "it('liste', () => {",
    "  expect(mount(Form).findAll('li')).toHaveLength(2);",
    "});",
    "",
  ].join("\n");
  const out = stabil(code, "vue-attach-to");
  assert.deepEqual(out.applied, [{ kind: "vue-attach-to", count: 3 }]);
  assert.match(
    out.code,
    /import \{ mount, shallowMount, enableAutoUnmount \} from '@vue\/test-utils';/,
  );
  assert.match(
    out.code,
    /import \{ afterEach \} from "vitest";\n\nenableAutoUnmount\(afterEach\);/,
  );
  assert.match(out.code, /mount\(Form, \{ props: \{ a: 1 \}, attachTo: document\.body \}\)/);
  assert.match(out.code, /expect\(mount\(Form, \{ attachTo: document\.body \}\)\.findAll/);
  assert.equal(out.code.match(/attachTo/g)!.length, 3);
});

test("vue-attach-to: kein zweites enableAutoUnmount, keine Änderung ohne Auslöser oder im React-Ziel", () => {
  const code = [
    "import { mount } from '@vue/test-utils';",
    "import { it, expect } from 'vitest';",
    "it('s', () => { expect(mount(B).isVisible()).toBe(true); });",
    "",
  ].join("\n");
  const setup = stabil(code, "vue-attach-to", { ...VUE_ZIEL, autoUnmountInSetup: true });
  assert.deepEqual(setup.applied, [{ kind: "vue-attach-to", count: 1 }]);
  assert.equal(setup.code.includes("enableAutoUnmount"), false);
  const eigen = stabil(code, "vue-attach-to");
  assert.match(eigen.code, /import \{ it, expect, afterEach \} from 'vitest';/);
  const ohne = code.replace("isVisible()", "text()");
  assert.deepEqual(applyTestTransforms(ohne, ["vue-attach-to"], VUE_ZIEL).applied, []);
  assert.deepEqual(applyTestTransforms(code, ["vue-attach-to"], REACT_ZIEL).applied, []);
  const gespreizt = [
    "import { mount } from '@vue/test-utils';",
    "const opts = { attachTo: '#app' };",
    "it('s', () => { expect(mount(B, opts).isVisible()).toBe(true); });",
    "",
  ].join("\n");
  const out = stabil(gespreizt, "vue-attach-to");
  assert.match(out.code, /mount\(B, opts\)/);
});

test("attribut-kleinschreibung: attributes('tabIndex') und attributes().className auf HTML-Namen", () => {
  const code = [
    "import { mount } from '@vue/test-utils';",
    "it('a', () => {",
    "  const w = mount(Tabs);",
    "  expect(w.find('li').attributes('tabIndex')).toBe('0');",
    "  expect(w.attributes().className).toContain('x');",
    "  expect(w.attributes()['htmlFor']).toBe('id');",
    "  expect(w.attributes().httpEquiv).toBe('y');",
    "  expect(w.attributes('viewBox')).toBe('0 0 1 1');",
    "  expect(w.attributes('aria-label')).toBe('z');",
    "});",
    "",
  ].join("\n");
  const out = stabil(code, "attribut-kleinschreibung");
  assert.deepEqual(out.applied, [{ kind: "attribut-kleinschreibung", count: 4 }]);
  assert.match(out.code, /attributes\('tabindex'\)\)\.toBe\('0'\)/);
  assert.match(out.code, /attributes\(\)\.class\)/);
  assert.match(out.code, /attributes\(\)\['for'\]/);
  assert.match(out.code, /attributes\(\)\["http-equiv"\]/);
  assert.match(out.code, /attributes\('viewBox'\)/);
  assert.notDeepEqual(assertionTexts(out.code), assertionTexts(code));
  assert.deepEqual(applyTestTransforms(code, ["attribut-kleinschreibung"], REACT_ZIEL).applied, []);
});

test("html-normalisierung nur bei einzeiligem Literal mit umbrechendem Kindelement", () => {
  const code = [
    "import { mount } from '@vue/test-utils';",
    "it('a', () => {",
    "  const w = mount(UIView);",
    "  expect(w.html()).toBe('<div><p>hallo</p></div>');",
    "  expect(w.find('a').html()).toEqual(`<ul><li>1</li></ul>`);",
    "  expect(w.html()).toBe('<span><b>x</b></span>');",
    "  expect(w.html()).toBe('<div>nur text</div>');",
    "  expect(w.html()).not.toBe('<div><p>x</p></div>');",
    "  expect(w.html()).toMatchSnapshot();",
    "});",
    "",
  ].join("\n");
  const out = stabil(code, "html-normalisierung");
  assert.deepEqual(out.applied, [{ kind: "html-normalisierung", count: 2 }]);
  assert.match(
    out.code,
    /expect\(w\.html\(\{ raw: true \}\)\)\.toBe\('<div><p>hallo<\/p><\/div>'\)/,
  );
  assert.match(out.code, /w\.find\('a'\)\.html\(\{ raw: true \}\)\)\.toEqual/);
  assert.match(out.code, /expect\(w\.html\(\)\)\.toBe\('<span><b>x<\/b><\/span>'\)/);
  assert.match(out.code, /expect\(w\.html\(\)\)\.not\.toBe/);
  assert.deepEqual(applyTestTransforms(code, ["html-normalisierung"], REACT_ZIEL).applied, []);
});

test("portal-dokument fragt bei Portal-Beleg über document.body und hängt Mounts ein", () => {
  const code = [
    "import { mount } from '@vue/test-utils';",
    "import { describe, it, expect } from 'vitest';",
    "",
    "function renderDialog(props = {}) {",
    "  return mount(Dialog, { props });",
    "}",
    "it('a', async () => {",
    "  const w = renderDialog();",
    "  expect(w.find('[role=dialog]').exists()).toBe(true);",
    "  expect(w.element.querySelector('button')).not.toBeNull();",
    "  expect(w.findAll('li').at(0)?.text()).toBe('eins');",
    "  expect(w.findComponent(Dialog).exists()).toBe(true);",
    "  expect(w.text()).toContain('Titel');",
    "});",
    "",
  ].join("\n");
  const context = { ...VUE_ZIEL, portalEvidence: true };
  const out = stabil(code, "portal-dokument", context);
  assert.deepEqual(out.applied, [{ kind: "portal-dokument", count: 3 }]);
  assert.match(
    out.code,
    /import \{ mount, enableAutoUnmount, DOMWrapper \} from '@vue\/test-utils';/,
  );
  assert.match(out.code, /expect\(new DOMWrapper\(document\.body\)\.find\('\[role=dialog\]'\)/);
  assert.match(out.code, /expect\(document\.body\.querySelector\('button'\)\)/);
  assert.match(out.code, /new DOMWrapper\(document\.body\)\.findAll\('li'\)\.at\(0\)/);
  assert.match(out.code, /w\.findComponent\(Dialog\)/);
  assert.match(out.code, /expect\(w\.text\(\)\)\.toContain\('Titel'\)/);
  assert.match(out.code, /mount\(Dialog, \{ props, attachTo: document\.body \}\)/);
  assert.match(out.code, /enableAutoUnmount\(afterEach\);/);
  assert.deepEqual(applyTestTransforms(code, ["portal-dokument"], VUE_ZIEL).applied, []);
  assert.deepEqual(
    applyTestTransforms(code, ["portal-dokument"], { ...REACT_ZIEL, portalEvidence: true }).applied,
    [],
  );
});

test("portal-dokument lässt Interaktionen, Zählungen, text() und mehrdeutige Wrapper unverändert", () => {
  const context = { ...VUE_ZIEL, portalEvidence: true };
  const kopf = ["import { mount } from '@vue/test-utils';", "import { it, expect } from 'vitest';"];
  const unverändert = (zeilen: string[]) => {
    const code = [...kopf, ...zeilen, ""].join("\n");
    assert.deepEqual(applyTestTransforms(code, ["portal-dokument"], context).applied, []);
  };
  // twoWrappers (Review): zwei Mounts im selben Test, das Dokument enthielte beide.
  unverändert([
    "it('only b has error', () => {",
    "  const a = mount(C, { props: { error: true } });",
    "  const b = mount(C, { props: { error: false } });",
    "  expect(b.find('.error').exists()).toBe(true);",
    "  expect(b.findAll('li').length).toBe(2);",
    "});",
  ]);
  unverändert([
    "it('i', async () => {",
    "  const w = mount(C);",
    "  await w.find('button').trigger('click');",
    "  const input = w.get('input');",
    "  expect(w.findAll('li').length).toBe(2);",
    "  expect(w.findAll('li')).toHaveLength(2);",
    "  expect(w.element.querySelectorAll('li').length).toBe(2);",
    "  expect(w.text()).toContain('x');",
    "});",
  ]);
  // Wrapper aus beforeAll lebt über mehrere Tests.
  unverändert([
    "let w: any;",
    "beforeAll(() => { w = mount(C); });",
    "it('b', () => { expect(w.find('span').exists()).toBe(true); });",
  ]);
});

test("Auto-Unmount nur, wenn jeder Wrapper in genau einem Test lebt (Review-Fälle)", () => {
  const kopf = [
    "import { mount } from '@vue/test-utils';",
    "import { describe, it, expect, beforeAll, beforeEach } from 'vitest';",
  ];
  const mit = (zeilen: string[]) => [...kopf, ...zeilen, ""].join("\n");
  // beforeAll (Review): Auto-Unmount nicht sicher und kein Abräumen vorhanden -> nicht einhängen,
  // sonst blieben Wrapper im Dokument.
  const beforeAll = stabil(
    mit([
      "describe('x', () => {",
      "  let w: any;",
      "  beforeAll(() => { w = mount(C); });",
      "  it('a', async () => { await w.find('button').trigger('click'); expect(w.text()).toContain('1'); });",
      "  it('b', () => { expect(w.find('span').exists()).toBe(true); });",
      "});",
    ]),
    "vue-attach-to",
  );
  assert.deepEqual(beforeAll.applied, []);
  // Mit vorhandenem Abräumen (afterAll/afterEach-unmount bzw. enableAutoUnmount) wird eingehängt.
  const mitCleanup = stabil(
    mit([
      "describe('x', () => {",
      "  let w: any;",
      "  beforeAll(() => { w = mount(C); });",
      "  afterEach(() => { w.unmount(); });",
      "  it('a', async () => { await w.find('button').trigger('click'); expect(w.text()).toContain('1'); });",
      "});",
    ]),
    "vue-attach-to",
  );
  assert.deepEqual(mitCleanup.applied, [{ kind: "vue-attach-to", count: 1 }]);
  assert.equal(mitCleanup.code.includes("enableAutoUnmount"), false);
  // Wrapper eines Tests in äußerer Variable, Modulebene, describe-Rumpf: weder Auto-Unmount noch
  // Einhängen.
  for (const zeilen of [
    [
      "let shared: any;",
      "it('a', async () => { shared = mount(C); await shared.trigger('click'); });",
      "it('b', () => { expect(shared.exists()).toBe(true); });",
    ],
    [
      "const w = mount(C);",
      "it('a', async () => { await w.trigger('click'); expect(1).toBe(1); });",
    ],
    [
      "describe('d', () => {",
      "  const w = mount(C);",
      "  it('a', async () => { await w.trigger('click'); expect(1).toBe(1); });",
      "});",
    ],
  ])
    assert.deepEqual(stabil(mit(zeilen), "vue-attach-to").applied, []);
  // beforeEach und lokale Mounts: Auto-Unmount wie RTL-Cleanup; manuelles unmount() bleibt gültig
  // (zweites app.unmount() warnt in Vue nur).
  for (const zeilen of [
    [
      "let w: any;",
      "beforeEach(() => { w = mount(C); });",
      "it('a', async () => { await w.trigger('click'); expect(1).toBe(1); });",
    ],
    [
      "it('u', async () => { const w = mount(C); await w.trigger('click'); w.unmount(); expect(1).toBe(1); });",
    ],
  ])
    assert.match(stabil(mit(zeilen), "vue-attach-to").code, /enableAutoUnmount\(afterEach\);/);
});

test("Invariante prüft auch expect in Callbacks (vi.waitFor) und nur die erlaubten Subjekt-Muster", () => {
  const code = [
    "import { mount } from '@vue/test-utils';",
    "import { it, expect, vi } from 'vitest';",
    "it('w', async () => {",
    "  const w = mount(C);",
    "  await vi.waitFor(() => expect(w.find('.x').exists()).toBe(true));",
    "});",
    "",
  ].join("\n");
  assert.deepEqual(assertionTexts(code), ["expect(w.find('.x').exists()).toBe(true)"]);
  const out = stabil(code, "portal-dokument", { ...VUE_ZIEL, portalEvidence: true });
  assert.match(
    out.code,
    /vi\.waitFor\(\(\) => expect\(new DOMWrapper\(document\.body\)\.find\('\.x'\)/,
  );
  assert.deepEqual(testAndExpectCounts(out.code), testAndExpectCounts(code));
  const vorher = "it('a', () => { expect(w.html()).toBe('<div><p>x</p></div>'); });";
  const erlaubt = vorher.replace("html()", "html({ raw: true })");
  assert.equal(assertionInvariant("html-normalisierung", vorher, erlaubt), true);
  assert.equal(
    assertionInvariant("html-normalisierung", vorher, vorher.replace("html()", "text()")),
    false,
  );
  assert.equal(assertionInvariant("portal-dokument", vorher, erlaubt), false);
  assert.equal(assertionInvariant("vue-attach-to", vorher, erlaubt), false);
  const waitFor = "await vi.waitFor(() => expect(w.find('.x').exists()).toBe(true));";
  assert.equal(
    assertionInvariant("portal-dokument", waitFor, waitFor.replace("toBe(true)", "toBe(false)")),
    false,
  );
});

test("portalEvidence je Testdatei: Portal in der Closure, dokumentweite Abfrage, keine Container-Abfrage", () => {
  const closure = ["export const D = () => createPortal(<div />, document.body);"];
  const rtl = "render(<D />); expect(screen.getByRole('dialog')).toBeInTheDocument();";
  assert.equal(portalEvidence(closure, rtl), true);
  assert.equal(portalEvidence(["import * as Dialog from '@radix-ui/react-dialog';"], rtl), true);
  assert.equal(portalEvidence(["export const D = () => <div />;"], rtl), false);
  assert.equal(portalEvidence(closure, "expect(container.firstChild).toBeNull();"), false);
  assert.equal(
    portalEvidence(closure, `${rtl} expect(container.querySelector('.x')).toBeNull();`),
    false,
  );
  assert.equal(portalEvidence(closure, undefined), false);
});

test("Transformation, die eine Erwartung verändern würde, wird abgewiesen", () => {
  assert.deepEqual(
    testAndExpectCounts("it('a', () => { expect(1).toBe(1); expect(2).toBe(2); });"),
    {
      tests: 1,
      expects: 2,
    },
  );
  assert.deepEqual(assertionShapes("expect(w.attributes('tabIndex')).toBe('0');"), [
    "expect(…).toBe('0')",
  ]);
});

test("Code-Lint meldet genau, was die Standard-Transformationen beheben", () => {
  const code = [
    "import { mount } from '@vue/test-utils';",
    "it('a', async () => {",
    "  const w = mount(Tabs);",
    "  await w.find('button').trigger('click');",
    "  expect(w.attributes('tabIndex')).toBe('0');",
    "  expect(w.html()).toBe('<div><p>x</p></div>');",
    "  expect(w.find('[role=dialog]').exists()).toBe(true);",
    "});",
    "",
  ].join("\n");
  const context = { ...VUE_ZIEL, portalEvidence: true };
  assert.deepEqual(
    transformierbareTestmuster(code, context).map((hit) => [hit.signature, hit.line]),
    [
      ["vue-mount-ohne-attach", 1],
      ["attribut-camelcase", 5],
      ["html-formatiert", 6],
      ["portal-wrapper-abfrage", 1],
    ],
  );
  const fixed = applyTestTransforms(code, STANDARD_TEST_TRANSFORMS, context);
  assert.deepEqual(transformierbareTestmuster(fixed.code, context), []);
  assert.deepEqual(testAndExpectCounts(fixed.code), testAndExpectCounts(code));
  assert.deepEqual(transformierbareTestmuster(code, REACT_ZIEL), []);
});

test("portal-dokument: beforeEach-Mount zählt für alle Tests seines describe (Nachreview-Proben)", () => {
  const kopf = [
    "import { mount } from '@vue/test-utils'",
    "import { it, expect, describe, beforeEach } from 'vitest'",
    "import X from './X.vue'",
  ];
  const mit = (zeilen: string[]) => [...kopf, ...zeilen, ""].join("\n");
  const portal = { ...VUE_ZIEL, portalEvidence: true } as TestTransformContext;
  // q.ts t1: beforeEach-Mount plus eigener Mount im Test sind zwei Wrapper.
  const zwei = mit([
    "describe('x', () => {",
    "  let outer",
    "  beforeEach(() => { outer = mount(X, { props: { open: true } }) })",
    "  it('a', () => {",
    "    const w = mount(X, { props: { open: false } })",
    "    expect(w.find('.dlg').exists()).toBe(true)",
    "  })",
    "})",
  ]);
  assert.deepEqual(applyTestTransforms(zwei, STANDARD_TEST_TRANSFORMS, portal).applied, []);
  // q.ts t2: ein beforeEach-Mount je Test -> Dokumentabfrage mit Auto-Unmount.
  const einer = applyTestTransforms(
    mit([
      "describe('x', () => {",
      "  let w",
      "  beforeEach(() => { w = mount(X) })",
      "  it('a', () => {",
      "    expect(w.find('.dlg').exists()).toBe(true)",
      "  })",
      "})",
    ]),
    STANDARD_TEST_TRANSFORMS,
    portal,
  );
  assert.deepEqual(einer.applied, [{ kind: "portal-dokument", count: 1 }]);
  assert.match(einer.code, /enableAutoUnmount\(afterEach\);/);
  assert.match(einer.code, /expect\(new DOMWrapper\(document\.body\)\.find\('\.dlg'\)/);
  // beforeEach eines anderen describe gilt nicht.
  const anderer = mit([
    "describe('x', () => {",
    "  let w",
    "  beforeEach(() => { w = mount(X) })",
    "})",
    "describe('y', () => {",
    "  it('a', () => {",
    "    const v = mount(X)",
    "    expect(v.find('.dlg').exists()).toBe(true)",
    "  })",
    "})",
  ]);
  assert.deepEqual(applyTestTransforms(anderer, STANDARD_TEST_TRANSFORMS, portal).applied, [
    { kind: "portal-dokument", count: 1 },
  ]);
  // p.ts: Wrapper über Tests geteilt -> Auto-Unmount unsicher -> kein Portal.
  const geteilt = mit([
    "describe('x', () => {",
    "  let wrapper",
    "  it('a', () => {",
    "    wrapper = mount(X)",
    "    expect(wrapper.find('.dlg').exists()).toBe(true)",
    "  })",
    "  it('b', () => {",
    "    wrapper = mount(X, { props: { open: false } })",
    "    expect(wrapper.find('.dlg').exists()).toBe(true)",
    "  })",
    "})",
  ]);
  assert.deepEqual(applyTestTransforms(geteilt, STANDARD_TEST_TRANSFORMS, portal).applied, []);
});

test("Invariante zählt und vergleicht auch expect.soft und expect.poll", () => {
  const soft = "expect.soft(w.find('.x').exists()).toBe(true);";
  assert.equal(testAndExpectCounts(soft).expects, 1);
  assert.equal(assertionInvariant("vue-attach-to", soft, soft.replace("true", "false")), false);
  const poll = "await expect.poll(() => w.text()).toBe('a');";
  assert.equal(assertionInvariant("html-normalisierung", poll, poll.replace("'a'", "'b'")), false);
  assert.equal(assertionInvariant("html-normalisierung", poll, poll), true);
});

test("afterEach zählt nur als Abräumen, wenn er genau die Wrapper-Bindung im eigenen describe abräumt", () => {
  const kopf = [
    "import { mount } from '@vue/test-utils'",
    "import { it, expect, describe, afterEach } from 'vitest'",
    "import X from './X.vue'",
  ];
  const mit = (zeilen: string[]) => [...kopf, ...zeilen, ""].join("\n");
  const portal = { ...VUE_ZIEL, portalEvidence: true } as TestTransformContext;
  const tests = [
    "it('a', () => { wrapper = mount(X); expect(wrapper.find('.dlg').exists()).toBe(true) })",
    "it('b', () => { wrapper = mount(X, { props: { open: false } }); expect(wrapper.find('.dlg').exists()).toBe(true) })",
  ];
  // r.ts: afterEach räumt eine andere Bindung ab.
  const andere = mit(["let wrapper, other", "afterEach(() => { other?.unmount() })", ...tests]);
  assert.deepEqual(applyTestTransforms(andere, STANDARD_TEST_TRANSFORMS, portal).applied, []);
  // r.ts: afterEach im inneren describe, Test b liegt außerhalb.
  const innen = mit([
    "let wrapper",
    "describe('inner', () => {",
    "  afterEach(() => { wrapper.unmount() })",
    `  ${tests[0]}`,
    "})",
    tests[1],
  ]);
  assert.deepEqual(applyTestTransforms(innen, STANDARD_TEST_TRANSFORMS, portal).applied, []);
  // Passender afterEach (auch mit ?.) auf Dateiebene: Einhängen ohne zusätzliches Auto-Unmount.
  const passend = applyTestTransforms(
    mit(["let wrapper", "afterEach(() => { wrapper?.unmount() })", ...tests]),
    STANDARD_TEST_TRANSFORMS,
    portal,
  );
  assert.deepEqual(passend.applied, [{ kind: "portal-dokument", count: 2 }]);
  assert.equal(passend.code.includes("enableAutoUnmount"), false);
  assert.match(passend.code, /wrapper = mount\(X, \{ attachTo: document\.body \}\)/);
});

test("Schon eingehängte Mounts: Auto-Unmount nur nachrüsten, wenn die Datei gar nicht abräumt", () => {
  const kopf = [
    "import { mount } from '@vue/test-utils';",
    "import { it, expect, afterEach } from 'vitest';",
  ];
  const mit = (zeilen: string[]) => [...kopf, ...zeilen, ""].join("\n");
  const ohne = stabil(
    mit([
      "it('a', async () => { const w = mount(C, { attachTo: document.body }); await w.trigger('click'); expect(1).toBe(1); });",
    ]),
    "vue-attach-to",
  );
  assert.deepEqual(ohne.applied, [{ kind: "vue-attach-to", count: 1 }]);
  assert.match(ohne.code, /enableAutoUnmount\(afterEach\);/);
  // Eigene Aufräumliste: weder doppeltes Auto-Unmount noch sonstige Änderung.
  const liste = mit([
    "const all: any[] = [];",
    "afterEach(() => { all.forEach((w) => w.unmount()); });",
    "it('a', async () => { const w = mount(C, { attachTo: document.body }); all.push(w); await w.trigger('click'); expect(1).toBe(1); });",
  ]);
  assert.deepEqual(applyTestTransforms(liste, ["vue-attach-to"], VUE_ZIEL).applied, []);
});

test("Mounts in Schleife oder Iterations-Callback sind mehrdeutig, it.each nicht; afterEach nur unbedingt", () => {
  const kopf = [
    "import { mount } from '@vue/test-utils'",
    "import { it, test, expect, afterEach } from 'vitest'",
    "import X from './X.vue'",
  ];
  const mit = (zeilen: string[]) => [...kopf, ...zeilen, ""].join("\n");
  const portal = { ...VUE_ZIEL, portalEvidence: true } as TestTransformContext;
  const keine = (zeilen: string[]) =>
    assert.deepEqual(
      applyTestTransforms(mit(zeilen), STANDARD_TEST_TRANSFORMS, portal).applied,
      [],
      zeilen.join("\n"),
    );
  // t.ts: for-of im Test.
  keine([
    "it('a', () => {",
    "  for (const open of [true, false]) {",
    "    const w = mount(X, { props: { open } })",
    "    expect(w.find('.dlg').exists()).toBe(true)",
    "  }",
    "})",
  ]);
  keine([
    "it('a', () => {",
    "  ;[true, false].forEach((open) => {",
    "    const w = mount(X, { props: { open } })",
    "    expect(w.find('.dlg').exists()).toBe(true)",
    "  })",
    "})",
  ]);
  // test.each: jede Zeile ist ein eigener Test mit eigenem afterEach -> erlaubt.
  assert.deepEqual(
    applyTestTransforms(
      mit([
        "test.each([true, false])('a %s', (open) => {",
        "  const w = mount(X, { props: { open } })",
        "  expect(w.find('.dlg').exists()).toBe(true)",
        "})",
      ]),
      STANDARD_TEST_TRANSFORMS,
      portal,
    ).applied,
    [{ kind: "portal-dokument", count: 1 }],
  );
  // Schleife im test.each-Rumpf bleibt gesperrt.
  keine([
    "test.each([1, 2])('a %s', (n) => {",
    "  for (const open of [true, false]) {",
    "    const w = mount(X, { props: { open, n } })",
    "    expect(w.find('.dlg').exists()).toBe(true)",
    "  }",
    "})",
  ]);
  // Hilfsfunktion mountet in einer Schleife.
  keine([
    "function alle() { const out = []; for (const o of [1, 2]) out.push(mount(X)); return out }",
    "it('a', async () => { const [w] = alle(); await w.trigger('click'); expect(w.find('.dlg').exists()).toBe(true) })",
  ]);
  // afterEach räumt nur bedingt ab (if): zählt nicht, geteilter Wrapper -> nicht transformieren.
  const tests = [
    "it('a', () => { wrapper = mount(X); expect(wrapper.find('.dlg').exists()).toBe(true) })",
    "it('b', () => { wrapper = mount(X, { props: { open: false } }); expect(wrapper.find('.dlg').exists()).toBe(true) })",
  ];
  keine(["let wrapper", "afterEach(() => { if (Math.random() > 2) wrapper.unmount() })", ...tests]);
  keine(["let wrapper", "afterEach(() => { try { wrapper.unmount() } catch {} })", ...tests]);
  assert.deepEqual(
    applyTestTransforms(
      mit(["let wrapper", "afterEach(() => wrapper.unmount())", ...tests]),
      STANDARD_TEST_TRANSFORMS,
      portal,
    ).applied,
    [{ kind: "portal-dokument", count: 2 }],
  );
});

test("Jeder übergebene Callback außer Test-/Hook-Rümpfen gilt als mehrfach (Abschlussprobe u.ts)", () => {
  const H = [
    "import { mount } from '@vue/test-utils'",
    "import { it, test, expect, describe, afterEach } from 'vitest'",
    "import X from './X.vue'",
    "",
  ].join("\n");
  const E = "expect(w.find('.dlg').exists()).toBe(true)";
  const portal = { ...VUE_ZIEL, portalEvidence: true } as TestTransformContext;
  const faelle: Record<string, [string, number]> = {
    forEach: [
      `it('a', () => { [true,false].forEach((open) => { const w = mount(X,{props:{open}}); ${E} }) })\n`,
      0,
    ],
    helperLoop: [
      `function mk(open) { return mount(X,{props:{open}}) }\nit('a', () => { for (const o of [true,false]) { const w = mk(o); ${E} } })\n`,
      0,
    ],
    arrayFrom: [
      `it('a', () => { Array.from([true,false], (open) => { const w = mount(X,{props:{open}}); ${E} }) })\n`,
      0,
    ],
    whileLoop: [
      `it('a', () => { let i=0; while(i++<2) { const w = mount(X,{props:{open:i===1}}); ${E} } })\n`,
      0,
    ],
    afterIf: [
      `let w\nafterEach(() => { if (false) w.unmount() })\nit('a', () => { w = mount(X); ${E} })\nit('b', () => { w = mount(X,{props:{open:false}}); ${E} })\n`,
      0,
    ],
    afterTry: [
      `let w\nafterEach(() => { try { w.unmount() } catch {} })\nit('a', () => { w = mount(X); ${E} })\nit('b', () => { w = mount(X,{props:{open:false}}); ${E} })\n`,
      0,
    ],
    eachShared: [
      `let w\ntest.each([true,false])('o=%s', (open) => { w = mount(X,{props:{open}}); ${E} })\n`,
      0,
    ],
    eachSharedAfter: [
      `let w\nafterEach(() => w.unmount())\ntest.each([true,false])('o=%s', (open) => { w = mount(X,{props:{open}}); ${E} })\n`,
      1,
    ],
    eachLocal: [
      `test.each([true,false])('o=%s', (open) => { const w = mount(X,{props:{open}}); ${E} })\n`,
      1,
    ],
    forIt: [
      `for (const open of [true,false]) it('o', () => { const w = mount(X,{props:{open}}); ${E} })\n`,
      1,
    ],
    helperModul: [
      `function render() { return mount(X) }\nit('a', () => { const w = render(); ${E} })\n`,
      1,
    ],
  };
  for (const [name, [rumpf, anzahl]] of Object.entries(faelle))
    assert.deepEqual(
      applyTestTransforms(H + rumpf, STANDARD_TEST_TRANSFORMS, portal).applied,
      anzahl ? [{ kind: "portal-dokument", count: anzahl }] : [],
      name,
    );
});

test("vue-wrapper-destrukturiert bindet Wrapper-Methoden an den Wrapper", () => {
  const code = [
    "import { mount } from '@vue/test-utils'",
    "import { expect, test } from 'vitest'",
    "test('a', async () => {",
    "  const { unmount, vm, setProps: sp } = mount(Gallery, { props: { id: 'x' } })",
    "  expect(window.location.hash).toBe('')",
    "  await sp({ id: 'y' })",
    "  unmount()",
    "  expect(vm).toBeDefined()",
    "})",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["vue-wrapper-destrukturiert"], VUE_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "vue-wrapper-destrukturiert", count: 1 }]);
  assert.match(
    out.code,
    /const mountedWrapper = mount\(Gallery, \{ props: \{ id: 'x' \} \}\), unmount = mountedWrapper\.unmount\.bind\(mountedWrapper\), vm = mountedWrapper\.vm, sp = mountedWrapper\.setProps\.bind\(mountedWrapper\)/,
  );
  assert.deepEqual(assertionTexts(out.code), assertionTexts(code));
  // Nur Felder ohne Methode, Rest-Element oder React-Ziel: unverändert.
  for (const [variante, kontext] of [
    ["const { vm, element } = mount(A)", VUE_ZIEL],
    ["const { unmount, ...rest } = mount(A)", VUE_ZIEL],
    ["const { unmount } = mount(A)", REACT_ZIEL],
  ] as const) {
    const quelle = code.replace(
      "const { unmount, vm, setProps: sp } = mount(Gallery, { props: { id: 'x' } })",
      variante,
    );
    assert.notEqual(quelle, code);
    assert.deepEqual(
      applyTestTransforms(quelle, ["vue-wrapper-destrukturiert"], kontext).applied,
      [],
      variante,
    );
  }
});

test("vue-wrapper-destrukturiert vergibt je Deklaration einen eigenen Namen", () => {
  const code = [
    "import { mount } from '@vue/test-utils'",
    "test('a', () => {",
    "  const mountedWrapper = 1",
    "  const { unmount } = mount(A)",
    "  const { unmount: u2 } = mount(B)",
    "  unmount(); u2()",
    "  expect(mountedWrapper).toBe(1)",
    "})",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["vue-wrapper-destrukturiert"], VUE_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "vue-wrapper-destrukturiert", count: 2 }]);
  assert.match(out.code, /const mountedWrapper2 = mount\(A\), unmount = mountedWrapper2\.unmount/);
  assert.match(out.code, /const mountedWrapper3 = mount\(B\), u2 = mountedWrapper3\.unmount/);
});

const STORE_PORT = [
  "import { vi, describe, it, expect } from 'vitest';",
  "import type { IUserProfile } from '@/interfaces';",
  "vi.mock('@/utils', () => ({ isDev: false }));",
  "import { useAuth } from '@/composables/useAuth';",
  "import { useMainStore } from '@/stores/main';",
  "describe('useAuth', () => {",
  "  it('a', () => {",
  "    const store = useMainStore();",
  "    const { token } = useAuth();",
  "    expect(token.value).toBe('');",
  "    store.userProfile = { uuid: '1' } as IUserProfile;",
  "  });",
  "});",
  "",
].join("\n");

test("modul-isolation lädt First-Party-Importe je Test neu (Beleg: createPinia im Quelltest)", () => {
  const kontext = { ...REACT_ZIEL, sourceStoreReset: true };
  const out = applyTestTransforms(STORE_PORT, ["modul-isolation"], kontext);
  assert.deepEqual(out.applied, [{ kind: "modul-isolation", count: 2 }]);
  assert.match(out.code, /import \{ vi, describe, it, expect, beforeEach \} from 'vitest';/);
  assert.match(out.code, /let useAuth!: typeof import\("@\/composables\/useAuth"\)\["useAuth"\];/);
  assert.match(
    out.code,
    /let useMainStore!: typeof import\("@\/stores\/main"\)\["useMainStore"\];/,
  );
  assert.match(
    out.code,
    /beforeEach\(async \(\) => \{\n {2}vi\.resetModules\(\);\n {2}\(\{ useAuth \} = await import\("@\/composables\/useAuth"\)\);\n {2}\(\{ useMainStore \} = await import\("@\/stores\/main"\)\);\n\}\);/,
  );
  assert.match(out.code, /import type \{ IUserProfile \} from '@\/interfaces';/);
  assert.deepEqual(assertionTexts(out.code), assertionTexts(STORE_PORT));
  assert.deepEqual(testAndExpectCounts(out.code), testAndExpectCounts(STORE_PORT));
});

test("modul-isolation greift nur mit Beleg und ohne Modulebenen-Nutzung oder Mock-Import", () => {
  const ohneBeleg = applyTestTransforms(STORE_PORT, ["modul-isolation"], REACT_ZIEL);
  assert.deepEqual(ohneBeleg.applied, []);
  const kontext = { ...REACT_ZIEL, sourceStoreReset: true };
  const modulebene = STORE_PORT.replace(
    "describe('useAuth', () => {",
    "const s = useMainStore();\ndescribe('useAuth', () => {",
  );
  assert.deepEqual(applyTestTransforms(modulebene, ["modul-isolation"], kontext).applied, []);
  const mockImport = STORE_PORT.replace(
    "vi.mock('@/utils'",
    "vi.mock('@/stores/main', () => ({ useMainStore: vi.fn() }));\nvi.mock('@/utils'",
  );
  assert.deepEqual(applyTestTransforms(mockImport, ["modul-isolation"], kontext).applied, []);
  assert.deepEqual(
    applyTestTransforms(STORE_PORT, ["modul-isolation"], { ...VUE_ZIEL, sourceStoreReset: true })
      .applied,
    [],
  );
});

const ENZYME_PORT = `import { describe, expect, it } from 'vitest';
import { mount, VueWrapper } from '@vue/test-utils';
import Viewer from '../Viewer.vue';

let wrapper: VueWrapper | undefined;

function open() {
  wrapper = mount(Viewer, { props: { visible: true } });
}

describe('Viewer', () => {
  it('close', async () => {
    open();
    await wrapper!.find('.react-viewer').trigger('transitionend');
    expect(wrapper!.find('.react-viewer').exists()).toBe(true);
    await wrapper!.find('.close').trigger('click', { button: 0 });
  });
});
`;

test("enzyme-portal-interaktion sucht Interaktionsziele auch im Teleport-Inhalt (Beleg: Enzyme + Portal)", () => {
  const kontext = { ...VUE_ZIEL, enzymePortalEvidence: true };
  const out = applyTestTransforms(ENZYME_PORT, ["enzyme-portal-interaktion"], kontext);
  assert.deepEqual(out.applied, [{ kind: "enzyme-portal-interaktion", count: 2 }]);
  assert.match(out.code, /import \{ mount, VueWrapper, DOMWrapper \} from '@vue\/test-utils';/);
  assert.match(
    out.code,
    /await findMitPortal\(wrapper!, '\.react-viewer'\)\.trigger\('transitionend'\);/,
  );
  assert.match(
    out.code,
    /await findMitPortal\(wrapper!, '\.close'\)\.trigger\('click', \{ button: 0 \}\);/,
  );
  assert.match(out.code, /expect\(wrapper!\.find\('\.react-viewer'\)\.exists\(\)\)/);
  assert.match(
    out.code,
    /return found\.exists\(\) \? found : new DOMWrapper\(document\.body\)\.find\(selector\);/,
  );
  assert.deepEqual(assertionTexts(out.code), assertionTexts(ENZYME_PORT));
  assert.deepEqual(
    applyTestTransforms(ENZYME_PORT, ["enzyme-portal-interaktion"], VUE_ZIEL).applied,
    [],
  );
});

test("enzymePortalEvidence verlangt Enzyme im Quelltest und ein Portal in der Quelle", () => {
  const portal = ["return ReactDOM.createPortal(<div />, document.body);"];
  assert.equal(enzymePortalEvidence(portal, "import { mount } from 'enzyme';"), true);
  assert.equal(
    enzymePortalEvidence(portal, "import { render } from '@testing-library/react';"),
    false,
  );
  assert.equal(enzymePortalEvidence(["return <div />;"], "import { mount } from 'enzyme';"), false);
  assert.equal(enzymePortalEvidence(portal, undefined), false);
});

test("vue-aktualisierung-abwarten wartet VTU-Aktualisierungen im Testrumpf ab", () => {
  const code = [
    "import { mount } from '@vue/test-utils'",
    "it('deregistriert beim Aushängen', () => {",
    "  const spy = vi.fn()",
    "  const rendered = mount(Comp, { props: { show: true } })",
    "  rendered.setProps({ show: false })",
    "  expect(spy).toHaveBeenCalled()",
    "})",
    "it('klickt', async () => {",
    "  const wrapper = mount(Comp)",
    "  const button = wrapper.find('button')",
    "  wrapper.get('[data-testid=\"a\"]').trigger('click')",
    "  button.trigger('click')",
    "  await wrapper.setProps({ a: 1 })",
    "  expect(wrapper.text()).toBe('x')",
    "})",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["vue-aktualisierung-abwarten"], VUE_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "vue-aktualisierung-abwarten", count: 3 }]);
  assert.match(out.code, /it\('deregistriert beim Aushängen', async \(\) => \{/);
  assert.match(out.code, /\n {2}await rendered\.setProps\(\{ show: false \}\)\n/);
  assert.match(out.code, /\n {2}await wrapper\.get\('\[data-testid="a"\]'\)\.trigger\('click'\)\n/);
  assert.match(out.code, /\n {2}await button\.trigger\('click'\)\n/);
  assert.equal(out.code.includes("await await"), false);
  assert.equal(out.code.includes("async async"), false);
  assert.deepEqual(
    applyTestTransforms(out.code, ["vue-aktualisierung-abwarten"], VUE_ZIEL).applied,
    [],
    "idempotent",
  );
});

test("vue-aktualisierung-abwarten nur React -> Vue, Testrumpf und Wrapper", () => {
  const H = "import { mount } from '@vue/test-utils'\n";
  const rumpf = [
    "it('x', () => {",
    "  const w = mount(Comp)",
    "  w.setProps({ a: 1 })",
    "  expect(w.text()).toBe('1')",
    "})",
    "",
  ].join("\n");
  assert.deepEqual(
    applyTestTransforms(H + rumpf, ["vue-aktualisierung-abwarten"], {
      sourceFw: "vue",
      targetFw: "vue",
    }).applied,
    [],
  );
  assert.deepEqual(
    applyTestTransforms(H + rumpf, ["vue-aktualisierung-abwarten"], REACT_ZIEL).applied,
    [],
  );
  const callback = [
    "it('x', () => {",
    "  const w = mount(Comp)",
    "  ;[1, 2].forEach((n) => { w.setProps({ a: n }) })",
    "  expect(w.text()).toBe('2')",
    "})",
    "",
  ].join("\n");
  assert.deepEqual(
    applyTestTransforms(H + callback, ["vue-aktualisierung-abwarten"], VUE_ZIEL).applied,
    [],
  );
  const hook = [
    "let w",
    "beforeEach(() => { w = mount(Comp); w.setProps({ a: 1 }) })",
    "it('x', () => { expect(w.text()).toBe('1') })",
    "",
  ].join("\n");
  assert.deepEqual(
    applyTestTransforms(H + hook, ["vue-aktualisierung-abwarten"], VUE_ZIEL).applied,
    [],
  );
  const fremd = [
    "it('x', () => {",
    "  const emitter = new Emitter()",
    "  emitter.trigger('change')",
    "  expect(emitter.count).toBe(1)",
    "})",
    "",
  ].join("\n");
  assert.deepEqual(
    applyTestTransforms(H + fremd, ["vue-aktualisierung-abwarten"], VUE_ZIEL).applied,
    [],
  );
  const each = [
    "it.each([1, 2])('x %i', (n) => {",
    "  const w = mount(Comp)",
    "  w.setProps({ a: n })",
    "  expect(w.text()).toBe(String(n))",
    "})",
    "",
  ].join("\n");
  assert.deepEqual(
    applyTestTransforms(H + each, ["vue-aktualisierung-abwarten"], VUE_ZIEL).applied,
    [],
  );
});

test("vue-trigger-eventinit entfernt von VTU überschriebene Ereignis-Optionen", () => {
  const code = [
    "import { mount } from '@vue/test-utils'",
    "it('klickt', async () => {",
    "  const wrapper = mount(Comp)",
    "  await getByText(wrapper, 'reset').trigger('click', {",
    "    bubbles: true,",
    "    cancelable: true,",
    "  })",
    "  await wrapper.trigger('keydown', { bubbles: true, key: 'Enter', composed: true })",
    "  await wrapper.trigger('click', { button: 1 })",
    "  expect(wrapper.text()).toBe('x')",
    "})",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["vue-trigger-eventinit"], VUE_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "vue-trigger-eventinit", count: 2 }]);
  assert.match(out.code, /await getByText\(wrapper, 'reset'\)\.trigger\('click'\)\n/);
  assert.match(out.code, /trigger\('keydown', \{ key: 'Enter', composed: true \}\)/);
  assert.match(out.code, /trigger\('click', \{ button: 1 \}\)/);
  assert.deepEqual(
    applyTestTransforms(out.code, ["vue-trigger-eventinit"], VUE_ZIEL).applied,
    [],
    "idempotent",
  );
});

test("vue-trigger-eventinit nur React -> Vue mit VTU und außerhalb von Assertions", () => {
  const rumpf = [
    "it('x', async () => {",
    "  await w.trigger('click', { bubbles: true })",
    "  expect(await w.trigger('click', { cancelable: true })).toBeUndefined()",
    "})",
    "",
  ].join("\n");
  const H = "import { mount } from '@vue/test-utils'\n";
  assert.deepEqual(applyTestTransforms(H + rumpf, ["vue-trigger-eventinit"], VUE_ZIEL).applied, [
    { kind: "vue-trigger-eventinit", count: 1 },
  ]);
  assert.deepEqual(applyTestTransforms(rumpf, ["vue-trigger-eventinit"], VUE_ZIEL).applied, []);
  assert.deepEqual(
    applyTestTransforms(H + rumpf, ["vue-trigger-eventinit"], REACT_ZIEL).applied,
    [],
  );
  const emitter = H + "it('x', () => { emitter.trigger('change', opts); expect(1).toBe(1) })\n";
  assert.deepEqual(applyTestTransforms(emitter, ["vue-trigger-eventinit"], VUE_ZIEL).applied, []);
});

test("vue-null-leer gibt nullable Refs in h()-Templates wie JSX leer aus", () => {
  const code = [
    "import { mount } from '@vue/test-utils'",
    "import { defineComponent, h, ref } from 'vue'",
    "const WebApp = defineComponent({",
    "  setup() {",
    "    const data = ref<string | null>(null)",
    "    const count = ref(0)",
    "    const label = shallowRef()",
    '    return () => h("div", { "data-testid": "web" }, `${data.value}:${count.value}:${label.value}`)',
    "  },",
    "})",
    "it('x', () => {",
    "  const w = mount(WebApp)",
    "  expect(w.text()).toEqual(':0:')",
    "})",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["vue-null-leer"], VUE_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "vue-null-leer", count: 2 }]);
  assert.match(
    out.code,
    /`\$\{data\.value \?\? ""\}:\$\{count\.value\}:\$\{label\.value \?\? ""\}`/,
  );
  assert.deepEqual(
    applyTestTransforms(out.code, ["vue-null-leer"], VUE_ZIEL).applied,
    [],
    "idempotent",
  );
});

test("vue-null-leer nur mit h aus vue, als h()-Kind und für nullable Refs", () => {
  const komponente = (zeile: string, imp = "import { h, ref } from 'vue'") =>
    [
      imp,
      "const data = ref(null)",
      "const text = ref('a')",
      zeile,
      "it('x', () => { expect(1).toBe(1) })",
      "",
    ].join("\n");
  const kein = (code: string, ctx = VUE_ZIEL) =>
    assert.deepEqual(applyTestTransforms(code, ["vue-null-leer"], ctx).applied, []);
  kein(komponente("const r = () => h('div', `${text.value}`)"));
  kein(komponente("const s = `${data.value}`"));
  kein(komponente("const r = () => h('div', `${data.value}`)", "import { ref } from 'vue'"));
  kein(komponente("const r = () => h('div', `${data.value}`)"), REACT_ZIEL);
  kein(komponente("const r = () => h(`${data.value}`)"));
  const verdeckt = [
    "import { h, ref } from 'vue'",
    "const A = { setup() { const tax = ref(undefined); return () => h('p', `${tax.value}`) } }",
    "const B = { setup() { const [tax] = useAtom(a); return () => h('p', `${tax.value}`) } }",
    "it('x', () => { expect(1).toBe(1) })",
    "",
  ].join("\n");
  const out = applyTestTransforms(verdeckt, ["vue-null-leer"], VUE_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "vue-null-leer", count: 1 }]);
  assert.match(
    out.code,
    /const tax = ref\(undefined\); return \(\) => h\('p', `\$\{tax\.value \?\? ""\}`\)/,
  );
  assert.match(out.code, /useAtom\(a\); return \(\) => h\('p', `\$\{tax\.value\}`\)/);
});

test("vue-eigener-text vergleicht wie getByText nur eigene Textknoten", () => {
  const code = [
    "import { mount } from '@vue/test-utils'",
    "it('zählt', () => {",
    "  const wrapper = mount(Navigation)",
    "  const selected = wrapper.findAll('*').filter((w) => w.text() === 'selected')",
    '  const other = wrapper.findAll("*").filter(el => text === el.text())',
    "  expect(selected.length).toBe(1)",
    "  expect(other.length).toBe(1)",
    "})",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["vue-eigener-text"], VUE_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "vue-eigener-text", count: 2 }]);
  assert.match(
    out.code,
    /filter\(\(w\) => Array\.from\(w\.element\.childNodes\)\.filter\(\(knoten\) => knoten\.nodeType === 3\)\.map\(\(knoten\) => knoten\.textContent\)\.join\(''\)\.replace\(\/\\s\+\/g, ' '\)\.trim\(\) === 'selected'\)/,
  );
  assert.match(out.code, /filter\(el => text === Array\.from\(el\.element\.childNodes\)/);
  assert.deepEqual(
    applyTestTransforms(out.code, ["vue-eigener-text"], VUE_ZIEL).applied,
    [],
    "idempotent",
  );
});

test("vue-eigener-text nur filter mit Gleichheit, nicht in Assertions, nur React -> Vue", () => {
  const H = "import { mount } from '@vue/test-utils'\n";
  const kein = (zeile: string, ctx = VUE_ZIEL, head = H) =>
    assert.deepEqual(
      applyTestTransforms(
        `${head}it('x', () => {\n  const w = mount(C)\n  ${zeile}\n  expect(1).toBe(1)\n})\n`,
        ["vue-eigener-text"],
        ctx,
      ).applied,
      [],
    );
  kein("const a = w.findAll('*').find((n) => n.text() === 'a')");
  kein("const a = w.findAll('*').filter((n) => /a/.test(n.text()))");
  kein("const a = w.findAll('div').filter((n) => n.text() === 'a')");
  kein("const a = w.findAll('*').filter((n) => n.text() === 'a')", REACT_ZIEL);
  kein("const a = w.findAll('*').filter((n) => n.text() === 'a')", VUE_ZIEL, "");
  kein("expect(w.findAll('*').filter((n) => n.text() === 'a')).toHaveLength(1)");
});

test("react-hook-rendern ruft First-Party-Hooks im Testrumpf über renderHook auf", () => {
  const code = [
    "import { describe, it, expect, vi } from 'vitest';",
    "import { useCodeEditor, useDiffEditor, helper } from './hook';",
    "",
    "it('liefert Schlüssel', () => {",
    "  const emit = vi.fn();",
    "  const result = useCodeEditor({ value: '' }, emit);",
    "  useDiffEditor({}, emit);",
    "  expect(result).toHaveProperty('container');",
    "  expect(typeof useCodeEditor).toBe('function');",
    "  expect(helper()).toBe(1);",
    "});",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["react-hook-rendern"], REACT_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "react-hook-rendern", count: 2 }]);
  assert.match(
    out.code,
    /const result = renderHook\(\(\) => useCodeEditor\(\{ value: '' \}, emit\)\)\.result\.current;/,
  );
  assert.match(out.code, /\n {2}renderHook\(\(\) => useDiffEditor\(\{\}, emit\)\);/);
  assert.match(
    out.code,
    /from '\.\/hook';\nimport \{ renderHook \} from '@testing-library\/react';\n/,
  );
  assert.deepEqual(
    applyTestTransforms(out.code, ["react-hook-rendern"], REACT_ZIEL).applied,
    [],
    "idempotent",
  );
  const mitRtl = code.replace(
    "import { describe",
    "import { render } from '@testing-library/react';\nimport { describe",
  );
  assert.match(
    applyTestTransforms(mitRtl, ["react-hook-rendern"], REACT_ZIEL).code,
    /import \{ render, renderHook \} from '@testing-library\/react';/,
  );
});

test("react-hook-rendern nur Vue -> React, Testrumpf, First-Party und ohne fremdes renderHook", () => {
  const kein = (code: string, ctx = REACT_ZIEL) =>
    assert.deepEqual(applyTestTransforms(code, ["react-hook-rendern"], ctx).applied, []);
  const rumpf = (imp: string, zeile = "const r = useX();") =>
    `${imp}\nit('x', () => {\n  ${zeile}\n  expect(r).toBe(1);\n});\n`;
  const H = "import { useX } from '../src/useX';";
  kein(rumpf(H), VUE_ZIEL);
  kein(rumpf("import { useX } from 'some-lib';"));
  kein(
    rumpf(
      "import { useX } from './x';\nimport { renderHook } from '@testing-library/react-hooks';",
    ),
  );
  kein(rumpf(H, "const r = renderHook(() => useX()).result.current;"));
  kein(`${H}\nconst r = useX();\nit('x', () => { expect(r).toBe(1); });\n`);
  kein(`${H}\nbeforeEach(() => { useX(); });\nit('x', () => { expect(1).toBe(1); });\n`);
  kein(`${H}\nit('x', () => { [1].forEach(() => { useX(); }); expect(1).toBe(1); });\n`);
  kein(`${H}\nit('x', () => { expect(useX()).toBe(1); });\n`);
  kein(`${H}\nit('x', () => { const useX = vi.fn(); useX(); expect(1).toBe(1); });\n`);
  kein(rumpf(H, "const r = useX(); r.save(1);"));
  kein(rumpf(H, "const { a } = useX();"));
});

const RTL_QUELLE = [
  "import { render } from '@testing-library/react'",
  "it('zeigt aktiv', async () => {",
  "  const r = render(<Active />)",
  "  expect(r.container.innerHTML).toBe('<a class=\"active\"></a>')",
  "})",
  "",
].join("\n");

test("vue-mount-abwarten wartet nach dem Mount einen Tick vor der Wrapper-Assertion", () => {
  const code = [
    "import { mount } from '@vue/test-utils'",
    "import { h } from 'vue'",
    "it('zeigt aktiv', async () => {",
    "  await routerGo('a')",
    "  const rendered = mountInRouter(h(Active))",
    "  expect(rendered.html()).toBe('<a class=\"active\"></a>')",
    "})",
    "it('synchron', () => {",
    "  const wrapper = mount(Comp, { props: { a: 1 } })",
    "  expect(wrapper.text()).toBe('1')",
    "})",
    "",
  ].join("\n");
  const context = { ...VUE_ZIEL, sourceTest: RTL_QUELLE };
  const out = applyTestTransforms(code, ["vue-mount-abwarten"], context);
  assert.deepEqual(out.applied, [{ kind: "vue-mount-abwarten", count: 2 }]);
  assert.match(out.code, /import \{ h, nextTick \} from 'vue'/);
  assert.match(
    out.code,
    /mountInRouter\(h\(Active\)\)\n {2}await nextTick\(\);\n {2}expect\(rendered\.html\(\)\)/,
  );
  assert.match(out.code, /it\('synchron', async \(\) => \{/);
  assert.match(out.code, /mount\(Comp, \{ props: \{ a: 1 \} \}\)\n {2}await nextTick\(\);\n/);
  assert.deepEqual(
    applyTestTransforms(out.code, ["vue-mount-abwarten"], context).applied,
    [],
    "idempotent",
  );
});

test("vue-mount-abwarten nur mit RTL-render im Quelltest und Assertion auf dem Wrapper", () => {
  const code = [
    "import { mount } from '@vue/test-utils'",
    "it('x', async () => {",
    "  const w = mount(Comp)",
    "  expect(spy).toHaveBeenCalled()",
    "})",
    "it('y', async () => {",
    "  const w = mount(Comp)",
    "  await w.setProps({ a: 1 })",
    "  expect(w.text()).toBe('1')",
    "})",
    "it.each([1])('z', async () => {",
    "  const w = mount(Comp)",
    "  expect(w.text()).toBe('1')",
    "})",
    "",
  ].join("\n");
  assert.deepEqual(
    applyTestTransforms(code, ["vue-mount-abwarten"], { ...VUE_ZIEL, sourceTest: RTL_QUELLE })
      .applied,
    [],
  );
  const direkt = [
    "import { mount } from '@vue/test-utils'",
    "it('x', () => {",
    "  const w = mount(Comp)",
    "  expect(w.text()).toBe('1')",
    "})",
    "",
  ].join("\n");
  assert.deepEqual(applyTestTransforms(direkt, ["vue-mount-abwarten"], VUE_ZIEL).applied, []);
  assert.deepEqual(
    applyTestTransforms(direkt, ["vue-mount-abwarten"], {
      ...VUE_ZIEL,
      sourceTest: "import { mount } from 'enzyme'\n",
    }).applied,
    [],
  );
  assert.deepEqual(
    applyTestTransforms(direkt, ["vue-mount-abwarten"], {
      ...REACT_ZIEL,
      sourceTest: RTL_QUELLE,
    }).applied,
    [],
  );
});

test("vue-mount-abwarten legt den nextTick-Import an, wenn vue nicht importiert ist", () => {
  const code = [
    "import { mount } from '@vue/test-utils'",
    "it('x', () => {",
    "  const w = mount(Comp)",
    "  expect(w.html()).toContain('a')",
    "})",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["vue-mount-abwarten"], {
    ...VUE_ZIEL,
    sourceTest: RTL_QUELLE,
  });
  assert.equal(out.code.startsWith("import { nextTick } from 'vue';\n"), true);
});

const FINDBY_QUELLE = [
  "import { render, screen, waitFor } from '@testing-library/react'",
  "it('wählt Minuten', async () => {",
  "  render(<Cron />)",
  "  await waitFor(() => user.click(screen.getByText('59')))",
  "  expect(await screen.findByText('1,4,59')).toBeVisible()",
  "})",
  "it('wechselt die Periode', async () => {",
  "  render(<Cron />)",
  "  await waitFor(() => {",
  "    expect(screen.getByTestId('a').textContent).toContain('year')",
  "    expect(screen.getByTestId('b').textContent).toContain('month')",
  "  })",
  "  expect(setValue).toHaveBeenCalled()",
  "})",
  "it('einmalig', async () => {",
  "  render(<Cron />)",
  "  expect(screen.getByText('x')).toBeVisible()",
  "})",
  "",
].join("\n");

test("vue-findby-abwarten lässt Assertions mit eigenem await unverändert", () => {
  const quelle = [
    "it('zeigt den Schritt', async () => {",
    "  render(<Form />)",
    "  expect(await screen.findByText('Schritt 2')).toBeTruthy()",
    "})",
    "",
  ].join("\n");
  const code = [
    "import { render } from '@testing-library/vue'",
    "it('zeigt den Schritt', async () => {",
    "  const { findByText } = render(Form)",
    "  expect(await findByText('Schritt 2')).toBeTruthy()",
    "})",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["vue-findby-abwarten"], {
    ...VUE_ZIEL,
    sourceTest: quelle,
  });
  assert.deepEqual(out.applied, []);
  assert.equal(out.code, code);
});

test("portal-dokument: Umbruch vor dem Abfrageglied bleibt eine erlaubte Änderung", () => {
  const vorher =
    "it('a', () => {\n  expect(\n    wrapper\n      .get('.x')\n      .text(),\n  ).toBe('y');\n});";
  const nachher = vorher.replace("wrapper", "new DOMWrapper(document.body)");
  assert.equal(assertionInvariant("portal-dokument", vorher, nachher), true);
  assert.equal(
    assertionInvariant("portal-dokument", vorher, nachher.replace("'.x'", "'.z'")),
    false,
  );
});

test("vue-findby-abwarten setzt im Quelltest wiederholte Assertions in vi.waitFor", () => {
  const code = [
    "import { mount } from '@vue/test-utils'",
    "import { afterEach } from 'vitest'",
    "it('wählt Minuten', async () => {",
    "  const wrapper = mount(Cron)",
    "  await clickText('59')",
    "  await flushPromises()",
    "  expect(getByText('1,4,59')?.isVisible()).toBe(true)",
    "})",
    "it('wechselt die Periode', () => {",
    "  const wrapper = mount(Cron)",
    "  expect(wrapper.get('[data-testid=\"a\"]').text()).toContain('year')",
    "  expect(wrapper.get('[data-testid=\"b\"]').text()).toContain('month')",
    "  expect(setValue).toHaveBeenCalled()",
    "})",
    "it('einmalig', async () => {",
    "  const wrapper = mount(Cron)",
    "  expect(wrapper.text()).toContain('x')",
    "})",
    "",
  ].join("\n");
  const context = { ...VUE_ZIEL, sourceTest: FINDBY_QUELLE };
  const out = applyTestTransforms(code, ["vue-findby-abwarten"], context);
  assert.deepEqual(out.applied, [{ kind: "vue-findby-abwarten", count: 2 }]);
  assert.match(out.code, /import \{ afterEach, vi \} from 'vitest'/);
  assert.match(
    out.code,
    /\n {2}await vi\.waitFor\(\(\) => \{\n {4}expect\(getByText\('1,4,59'\)\?\.isVisible\(\)\)\.toBe\(true\)\n {2}\}\);\n/,
  );
  assert.match(out.code, /it\('wechselt die Periode', async \(\) => \{/);
  assert.match(
    out.code,
    /await vi\.waitFor\(\(\) => \{\n {4}expect\(wrapper\.get\('\[data-testid="a"\]'\)\.text\(\)\)\.toContain\('year'\)\n {4}expect\(wrapper\.get\('\[data-testid="b"\]'\)\.text\(\)\)\.toContain\('month'\)\n {2}\}\);\n {2}expect\(setValue\)/,
  );
  assert.match(
    out.code,
    /it\('einmalig', async \(\) => \{\n {2}const wrapper = mount\(Cron\)\n {2}expect/,
  );
  assert.deepEqual(
    applyTestTransforms(out.code, ["vue-findby-abwarten"], context).applied,
    [],
    "idempotent",
  );
});

test("vue-findby-abwarten nur mit passender Zuordnung zum Quelltest", () => {
  const anderer = [
    "it('wählt Minuten', async () => {",
    "  expect(a).toBe(1)",
    "  expect(getByText('1,4,59')?.isVisible()).toBe(true)",
    "})",
    "it('unbekannt', async () => {",
    "  expect(getByText('1,4,59')?.isVisible()).toBe(true)",
    "})",
    "",
  ].join("\n");
  const context = { ...VUE_ZIEL, sourceTest: FINDBY_QUELLE };
  assert.deepEqual(applyTestTransforms(anderer, ["vue-findby-abwarten"], context).applied, []);
  const passend = [
    "it('wählt Minuten', async () => {",
    "  expect(getByText('1,4,59')?.isVisible()).toBe(true)",
    "})",
    "",
  ].join("\n");
  assert.deepEqual(applyTestTransforms(passend, ["vue-findby-abwarten"], VUE_ZIEL).applied, []);
  assert.deepEqual(
    applyTestTransforms(passend, ["vue-findby-abwarten"], {
      ...REACT_ZIEL,
      sourceTest: FINDBY_QUELLE,
    }).applied,
    [],
  );
  const neu = applyTestTransforms(passend, ["vue-findby-abwarten"], context);
  assert.equal(neu.code.startsWith("import { vi } from 'vitest';\n"), true);
});

test("Synth-Transformationen sind nicht Teil von standard", () => {
  assert.deepEqual(SYNTH_TEST_TRANSFORMS, ["getattribute-undefined", "vue-auto-unmount"]);
  for (const kind of SYNTH_TEST_TRANSFORMS) {
    assert.equal(STANDARD_TEST_TRANSFORMS.includes(kind), false);
    assert.equal(TEST_TRANSFORM_KINDS.includes(kind), true);
  }
  const code = [
    "import { mount } from '@vue/test-utils'",
    "it('a', () => {",
    "  mount(Comp)",
    "  expect(el.getAttribute('x')).toBeUndefined()",
    "})",
    "",
  ].join("\n");
  const context = { ...VUE_ZIEL, sourceTest: RTL_QUELLE, autoUnmountBeleg: true };
  assert.deepEqual(applyTestTransforms(code, STANDARD_TEST_TRANSFORMS, context).applied, []);
});

test("getattribute-undefined: fehlendes Attribut ist null (Belegfall vue-datepicker PickerCells)", () => {
  const code = [
    "it('a', () => {",
    "  expect(buttons[0].getAttribute('data-test-tabbable-cell')).toBeUndefined()",
    "  expect((el as HTMLElement).getAttribute('id')).toBeUndefined();",
    "  expect(container.querySelector('a')!.getAttribute(name)).toBeUndefined()",
    "})",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["getattribute-undefined"], REACT_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "getattribute-undefined", count: 3 }]);
  assert.equal(out.code, code.replaceAll(".toBeUndefined()", ".toBeNull()"));
  assert.deepEqual(
    applyTestTransforms(out.code, ["getattribute-undefined"], REACT_ZIEL).applied,
    [],
  );
  assert.deepEqual(
    applyTestTransforms(code, ["getattribute-undefined"], VUE_ZIEL).applied,
    out.applied,
  );
});

test("getattribute-undefined: nicht bei optionaler Kette, .not, anderen Subjekten und Matchern", () => {
  for (const zeile of [
    "expect(container.querySelector('a')?.getAttribute('href')).toBeUndefined()",
    "expect(el?.getAttribute('href')).toBeUndefined()",
    "expect(el.getAttribute('href')).not.toBeUndefined()",
    "expect(el.getAttribute('href')).toBeNull()",
    "expect(el.getAttribute('href')).toBe(undefined)",
    "expect(wrapper.attributes('href')).toBeUndefined()",
    "expect(el.getAttribute('href')?.length).toBeUndefined()",
    "expect(el.getAttribute).toBeUndefined()",
    "expect(props.getAttribute).toBeUndefined()",
    "// expect(el.getAttribute('href')).toBeUndefined()",
  ]) {
    const code = `it('a', () => {\n  ${zeile}\n})\n`;
    assert.deepEqual(
      applyTestTransforms(code, ["getattribute-undefined"], REACT_ZIEL).applied,
      [],
      zeile,
    );
  }
});

// Belegfall raviger useNavigationPrompt (react→vue): der Port mountet in jedem Test, räumt aber
// nur in einzelnen ab; Listener früherer Tests bleiben aktiv.
const AUTO_UNMOUNT_PORT = [
  "import { defineComponent } from 'vue'",
  "import { mount } from '@vue/test-utils'",
  "import { vi } from 'vitest'",
  "import { navigate, useNavigationPrompt } from '../src/main'",
  "",
  "describe('useNavigationPrompt', () => {",
  "  it('uses the default prompt', () => {",
  "    window.confirm = vi.fn().mockReturnValue(false)",
  "    mount(Prompt)",
  "    navigate('/target')",
  "    expect(window.confirm).toHaveBeenCalledWith('x')",
  "  })",
  "  it('removes its handler after unmounting', () => {",
  "    const wrapper = mount(Prompt)",
  "    wrapper.unmount()",
  "    expect(window.confirm).not.toHaveBeenCalled()",
  "  })",
  "})",
  "",
].join("\n");

test("vue-auto-unmount fügt enableAutoUnmount ein, wenn der Quelltest Testing Library nutzt", () => {
  const context = { ...VUE_ZIEL, sourceTest: RTL_QUELLE };
  const out = applyTestTransforms(AUTO_UNMOUNT_PORT, ["vue-auto-unmount"], context);
  assert.deepEqual(out.applied, [{ kind: "vue-auto-unmount", count: 1 }]);
  assert.match(out.code, /import \{ mount, enableAutoUnmount \} from '@vue\/test-utils'/);
  assert.match(out.code, /import \{ vi, afterEach \} from 'vitest'/);
  assert.match(out.code, /from '\.\.\/src\/main'\n\nenableAutoUnmount\(afterEach\);\n\ndescribe\(/);
  assert.deepEqual(applyTestTransforms(out.code, ["vue-auto-unmount"], context).applied, []);
});

test("vue-auto-unmount: Beleg ist der Quelltest mit Testing Library oder ein Original-Zieltest", () => {
  const run = (context: TestTransformContext) =>
    applyTestTransforms(AUTO_UNMOUNT_PORT, ["vue-auto-unmount"], context).applied.length;
  assert.equal(run(VUE_ZIEL), 0);
  assert.equal(run({ ...VUE_ZIEL, sourceTest: "import { mount } from 'enzyme'" }), 0);
  assert.equal(run({ ...VUE_ZIEL, autoUnmountBeleg: true }), 1);
  assert.equal(run({ ...VUE_ZIEL, sourceTest: RTL_QUELLE }), 1);
  assert.equal(run({ ...REACT_ZIEL, sourceTest: RTL_QUELLE, autoUnmountBeleg: true }), 0);
  assert.equal(run({ ...VUE_ZIEL, sourceTest: RTL_QUELLE, autoUnmountInSetup: true }), 0);
});

test("vue-auto-unmount: nicht bei vorhandenem Abräumen, ohne mount und bei geteilten Wrappern", () => {
  const context = { ...VUE_ZIEL, sourceTest: RTL_QUELLE };
  const kein = (code: string) =>
    assert.deepEqual(applyTestTransforms(code, ["vue-auto-unmount"], context).applied, [], code);
  const H = "import { mount } from '@vue/test-utils'\nimport { afterEach, vi } from 'vitest'\n";
  kein(
    H.replace("mount }", "mount, enableAutoUnmount }") +
      "enableAutoUnmount(afterEach)\nit('a', () => { mount(C); expect(1).toBe(1) })\n",
  );
  kein(
    `${H}let w: any\nafterEach(() => { w.unmount() })\nit('a', () => { w = mount(C); expect(1).toBe(1) })\n`,
  );
  kein(
    `${H}it('a', () => { const w = mount(C); expect(1).toBe(1); w.unmount() })\n` +
      "it('b', () => { const w = mount(C); w.unmount(); expect(1).toBe(1) })\n",
  );
  kein(`${H}const w = mount(C)\nit('a', () => { expect(w.text()).toBe('') })\n`);
  kein(
    `${H}describe('x', () => {\n  let w: any\n  beforeAll(() => { w = mount(C) })\n  it('a', () => { expect(w.text()).toBe('') })\n})\n`,
  );
  kein("import { ref } from 'vue'\nit('a', () => { expect(ref(1).value).toBe(1) })\n");
  kein(
    "import { render } from '@testing-library/vue'\nit('a', () => { render(C); expect(1).toBe(1) })\n",
  );
});

test("Gezielte Transformationen sind nicht Teil von standard", () => {
  assert.deepEqual(TARGETED_TEST_TRANSFORMS, [
    "store-aktion-spy",
    "vi-mock-original-erhalten",
    "vitest-umgebung-dom",
    "style-tohavestyle",
    "react-keypress-charcode",
    "vue-attachto-mountelement",
    "dragevent-datatransfer",
  ]);
  for (const kind of TARGETED_TEST_TRANSFORMS) {
    assert.equal(STANDARD_TEST_TRANSFORMS.includes(kind), false);
    assert.equal(TEST_TRANSFORM_KINDS.includes(kind), true);
  }
});

const LOGIN_PORT = [
  "import { describe, expect, it, vi } from 'vitest'",
  "import { render } from '@testing-library/react'",
  "import { useUserStore } from 'src/store/user'",
  "describe('login', () => {",
  "  it('a', async () => {",
  "    render(<Login />)",
  "    const store = useUserStore()",
  "    await submit()",
  "    expect(store.updateUser).toHaveBeenCalledWith(user)",
  "    expect(store.user).toBe(null)",
  "  })",
  "})",
  "",
].join("\n");

test("store-aktion-spy kapselt geprüfte Store-Aktionen wie createTestingPinia", () => {
  const context = { ...REACT_ZIEL, sourceTestingPinia: true };
  const out = applyTestTransforms(LOGIN_PORT, ["store-aktion-spy"], context);
  assert.deepEqual(out.applied, [{ kind: "store-aktion-spy", count: 1 }]);
  assert.match(out.code, /const store = useUserStore\(\)\n    vi\.spyOn\(store, 'updateUser'\)\n/);
  assert.deepEqual(testAndExpectCounts(out.code), testAndExpectCounts(LOGIN_PORT));
  // Idempotent: vorhandener Spy wird nicht verdoppelt.
  assert.deepEqual(applyTestTransforms(out.code, ["store-aktion-spy"], context).applied, []);
});

test("store-aktion-spy nur mit Pinia-Beleg, nur Vue -> React, ergänzt den vi-Import", () => {
  assert.deepEqual(applyTestTransforms(LOGIN_PORT, ["store-aktion-spy"], REACT_ZIEL).applied, []);
  assert.deepEqual(
    applyTestTransforms(LOGIN_PORT, ["store-aktion-spy"], {
      ...VUE_ZIEL,
      sourceTestingPinia: true,
    }).applied,
    [],
  );
  const ohneVi = LOGIN_PORT.replace("describe, expect, it, vi", "describe, expect, it");
  const out = applyTestTransforms(ohneVi, ["store-aktion-spy"], {
    ...REACT_ZIEL,
    sourceTestingPinia: true,
  });
  assert.match(out.code, /import \{ describe, expect, it, vi \} from 'vitest'/);
  const keinSpyMatcher = LOGIN_PORT.replace("toHaveBeenCalledWith(user)", "toBe(user)");
  assert.deepEqual(
    applyTestTransforms(keinSpyMatcher, ["store-aktion-spy"], {
      ...REACT_ZIEL,
      sourceTestingPinia: true,
    }).applied,
    [],
  );
});

const MOCK_PORT = [
  "import { expect, it, vi } from 'vitest'",
  "vi.mock('src/utils/toolkit.vue', () => ({",
  "  useSelector: mockUseSelector,",
  "  useDispatch: () => mockDispatch,",
  "}))",
  "vi.mock('./andere', () => ({ x: 1 }))",
  "vi.mock('lodash', () => ({ debounce: (f) => f }))",
  "it('a', () => {",
  "  expect(run()).toBe(1)",
  "})",
  "",
].join("\n");
const MOCK_QUELLE = "jest.mock('react-redux', () => ({ useSelector: jest.fn() }))\n";

test("vi-mock-original-erhalten ergänzt nur belegte Erstmodul-Factories um importOriginal", () => {
  const context = {
    ...VUE_ZIEL,
    sourceTest: MOCK_QUELLE,
    unvollstaendigeMocks: () => new Set(["src/utils/toolkit.vue", "lodash"]),
  };
  const out = applyTestTransforms(MOCK_PORT, ["vi-mock-original-erhalten"], context);
  assert.deepEqual(out.applied, [{ kind: "vi-mock-original-erhalten", count: 1 }]);
  assert.match(
    out.code,
    /vi\.mock\('src\/utils\/toolkit\.vue', async \(importOriginal\) => \(\{\n {2}\.\.\.\(await importOriginal<Record<string, unknown>>\(\)\),\n {2}useSelector: mockUseSelector,/,
  );
  assert.match(out.code, /vi\.mock\('\.\/andere', \(\) => \(\{ x: 1 \}\)\)/);
  assert.match(out.code, /vi\.mock\('lodash', \(\) =>/);
  assert.deepEqual(
    applyTestTransforms(out.code, ["vi-mock-original-erhalten"], context).applied,
    [],
  );
});

test("vi-mock-original-erhalten ohne Beleg unverändert", () => {
  const belegt = () => new Set(["src/utils/toolkit.vue"]);
  assert.deepEqual(
    applyTestTransforms(MOCK_PORT, ["vi-mock-original-erhalten"], {
      ...VUE_ZIEL,
      sourceTest: "jest.mock('../store', () => ({}))\n",
      unvollstaendigeMocks: belegt,
    }).applied,
    [],
  );
  assert.deepEqual(
    applyTestTransforms(MOCK_PORT, ["vi-mock-original-erhalten"], {
      ...VUE_ZIEL,
      sourceTest: MOCK_QUELLE,
      unvollstaendigeMocks: () => new Set(),
    }).applied,
    [],
  );
});

test("vitest-umgebung-dom entfernt die node-Umgebung nur bei rendernden Tests", () => {
  const code = [
    "/**",
    " * @vitest-environment node",
    " */",
    "",
    "import { renderHook } from '@testing-library/react'",
    "it('a', () => {",
    "  expect(renderHook(() => useX()).result.current).toBe(1)",
    "})",
    "",
  ].join("\n");
  const out = applyTestTransforms(code, ["vitest-umgebung-dom"], REACT_ZIEL);
  assert.deepEqual(out.applied, [{ kind: "vitest-umgebung-dom", count: 1 }]);
  assert.equal(out.code.startsWith("import { renderHook } from '@testing-library/react'\n"), true);

  const mitText = code.replace(
    " * @vitest-environment node",
    " * Kopf\n * @vitest-environment node",
  );
  assert.equal(
    applyTestTransforms(mitText, ["vitest-umgebung-dom"], REACT_ZIEL).code.startsWith(
      "/**\n * Kopf\n */\n",
    ),
    true,
  );
  const ohneRender = code.replace("'@testing-library/react'", "'./x'");
  assert.deepEqual(
    applyTestTransforms(ohneRender, ["vitest-umgebung-dom"], REACT_ZIEL).applied,
    [],
  );
  const jsdom = code.replace("environment node", "environment jsdom");
  assert.deepEqual(applyTestTransforms(jsdom, ["vitest-umgebung-dom"], REACT_ZIEL).applied, []);
});

test("style-tohavestyle prüft den Stil wie der Quelltest über toHaveStyle", () => {
  const code = [
    "import { mount } from '@vue/test-utils'",
    "it('a', () => {",
    "  const element = mount(C).find('[data-testid=\"x\"]').element",
    "  expect(element.getAttribute('style')).toContain('width: 500px');",
    "  expect(element.getAttribute('style')).toContain('color: red');",
    "})",
    "",
  ].join("\n");
  const sourceTest = "expect(getByTestId('x')).toHaveStyle('width: 500px');\n";
  const out = applyTestTransforms(code, ["style-tohavestyle"], { ...VUE_ZIEL, sourceTest });
  assert.deepEqual(out.applied, [{ kind: "style-tohavestyle", count: 1 }]);
  assert.match(out.code, /expect\(element\)\.toHaveStyle\('width: 500px'\)/);
  assert.match(out.code, /getAttribute\('style'\)\)\.toContain\('color: red'\)/);
  assert.equal(applyTestTransforms(code, ["style-tohavestyle"], VUE_ZIEL).applied.length, 0);
});

test("react-keypress-charcode ergänzt den Zeichencode nur mit VTU-keypress im Quelltest", () => {
  const code = [
    "import { fireEvent } from '@testing-library/react'",
    "it('a', () => {",
    "  fireEvent.keyPress(item, { key: 'Enter' });",
    "  fireEvent.keyPress(item, { key: ' ' });",
    "  fireEvent.keyPress(item, { key: 'Escape' });",
    "  fireEvent.keyPress(item, { key: 'Enter', charCode: 13 });",
    "  expect(spy).toHaveBeenCalled()",
    "})",
    "",
  ].join("\n");
  const sourceTest =
    "await item.trigger('keypress.enter');\nawait item.trigger('keypress.space');\n";
  const out = applyTestTransforms(code, ["react-keypress-charcode"], { ...REACT_ZIEL, sourceTest });
  assert.deepEqual(out.applied, [{ kind: "react-keypress-charcode", count: 2 }]);
  assert.match(
    out.code,
    /\{ key: 'Enter', charCode: 13 \}\);\n  fireEvent\.keyPress\(item, \{ key: ' ', charCode: 32 \}/,
  );
  assert.match(out.code, /\{ key: 'Escape' \}/);
  assert.equal(
    applyTestTransforms(code, ["react-keypress-charcode"], REACT_ZIEL).applied.length,
    0,
  );
});

test("vue-attachto-mountelement liest die Kinder des VTU-Mount-Elements", () => {
  const code = [
    "import { mount } from '@vue/test-utils'",
    "it('a', () => {",
    "  const container = document.createElement('div')",
    "  mount(C, { props: {}, attachTo: container })",
    "  const nodes = Array.from(container.childNodes)",
    "  expect(container.childNodes).toHaveLength(1)",
    "  expect(nodes.length).toBe(0)",
    "})",
    "",
  ].join("\n");
  const sourceTest =
    "const { container } = render(<C />)\nexpect(container.childNodes.length).toBe(0)\n";
  const out = applyTestTransforms(code, ["vue-attachto-mountelement"], { ...VUE_ZIEL, sourceTest });
  assert.deepEqual(out.applied, [{ kind: "vue-attachto-mountelement", count: 2 }]);
  assert.match(
    out.code,
    /Array\.from\(\(container\.firstElementChild \?\? container\)\.childNodes\)/,
  );
  assert.match(out.code, /expect\(\(container\.firstElementChild \?\? container\)\.childNodes\)/);
  assert.equal(
    applyTestTransforms(code, ["vue-attachto-mountelement"], VUE_ZIEL).applied.length,
    0,
  );
});

test("dragevent-datatransfer übergibt dataTransfer wie das Original direkt am Ereignis", () => {
  const code = [
    "it('a', () => {",
    "  const start = new DragEvent('dragstart', { bubbles: true, dataTransfer: dt })",
    "  target.dispatchEvent(start)",
    "  target.dispatchEvent(new DragEvent('dragend', { bubbles: true }))",
    "  expect(setData).toHaveBeenCalled()",
    "})",
    "",
  ].join("\n");
  const sourceTest =
    "const start = new Event('dragstart') as any\nstart.dataTransfer = { setData }\n";
  const out = applyTestTransforms(code, ["dragevent-datatransfer"], { ...REACT_ZIEL, sourceTest });
  assert.deepEqual(out.applied, [{ kind: "dragevent-datatransfer", count: 1 }]);
  assert.match(
    out.code,
    /Object\.assign\(new Event\('dragstart', \{ bubbles: true \}\), \{ dataTransfer: dt \}\)/,
  );
  assert.match(out.code, /new DragEvent\('dragend'/);
  const mitDragEvent = "const e = new DragEvent('drop', { dataTransfer: dt })\n";
  assert.equal(
    applyTestTransforms(code, ["dragevent-datatransfer"], {
      ...REACT_ZIEL,
      sourceTest: mitDragEvent,
    }).applied.length,
    0,
  );
});
