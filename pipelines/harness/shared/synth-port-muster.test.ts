import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  childrenAlsProp,
  classnameSplit,
  dispatchOhneBubbles,
  elementAbfrage,
  farbeLiteral,
  fireeventEreignisinstanz,
  globalAssignments,
  istFarbliteral,
  setupGlobalUeberschrieben,
  setupGlobals,
  setvalueAlsChange,
  synthPortMuster,
  testUtilityFremdimport,
  textOhneTrim,
  vueTextVorfahr,
} from "./synth-port-muster.js";
import { OPTIONAL_TESTCODE_SIGNATURES } from "./testcode-signatures.js";

const lines = (hits: Array<{ line: number }>) => hits.map((hit) => hit.line);

describe("children-als-prop (Vue-Ziel)", () => {
  test("trifft children in props/propsData der Mount-Optionen und im Props-Objekt von h()", () => {
    const code = [
      "const a = mount(Item, {",
      "  props: {",
      "    children: 'Child content'",
      "  }",
      "});",
      "const b = shallowMount(Item, { propsData: { 'children': [h('i')] } });",
      "const c = render(Item, { props: { to: '/', children } });",
      "const d = () => h(TabPanel, { key: 1, children: [h('span', text)] });",
    ].join("\n");
    const hits = childrenAlsProp(code);
    expect(lines(hits)).toEqual([3, 6, 7, 8]);
    expect(hits[0]).toMatchObject({ signature: "children-als-prop" });
    expect(hits[0].hinweis).toContain("slots: { default: … }");
  });

  test("kein Treffer bei Slots, verschachtelten Schlüsseln, Kommentaren, Strings und DOM-Elementen", () => {
    const code = [
      "const a = mount(Item, { slots: { default: () => h('i') } });",
      "const b = mount(Item, { props: { node: { children: [] } } });",
      "// mount(Item, { props: { children: 'x' } })",
      "const text = \"mount(Item, { props: { children: 'x' } })\";",
      "const c = h('div', { children: 'x' });",
      "const d = mount(Item, { global: { stubs: { children: true } } });",
      "expect(wrapper.element.children.length).toBe(2);",
    ].join("\n");
    expect(childrenAlsProp(code)).toEqual([]);
  });

  test("kein Treffer, wenn ein Referenzport children selbst als Prop übergibt", () => {
    const code = "mount(Link, { props: { children: 'Hello' } });";
    const referenz = "mount(Link, { props: { href: '/', children: 'Hello, world!' } });";
    expect(childrenAlsProp(code)).toHaveLength(1);
    expect(childrenAlsProp(code, [referenz])).toEqual([]);
    expect(childrenAlsProp(code, ["mount(Link, { slots: { default: 'Hello' } });"])).toHaveLength(
      1,
    );
  });
});

describe("element-abfrage (Vue-Ziel)", () => {
  test("trifft querySelector unmittelbar auf dem Element eines Mount-Wrappers", () => {
    const code = [
      "const wrapper = mount(ProgressLine, { props: { className: 'custom' } });",
      "expect(wrapper.element.querySelector('.dtc-progress-line')?.classList.contains('custom')).toBe(true);",
      "expect(wrapper.element.querySelectorAll('.btn')).toHaveLength(2);",
    ].join("\n");
    const hits = elementAbfrage(code);
    expect(lines(hits)).toEqual([2, 3]);
    expect(hits[0].hinweis).toContain("`wrapper.find(X)`");
    expect(hits[1].hinweis).toContain("`wrapper.findAll(X)`");
  });

  test("erkennt Wrapper aus lokalen Mount-Helfern und späterer Zuweisung", () => {
    const code = [
      "function mountItem(props = {}) {",
      "  return mount(Item, { props });",
      "}",
      "const factory = (props = {}) => mount(Item, { props });",
      "let late: VueWrapper<any>;",
      "beforeEach(() => { late = mountItem(); });",
      "const item = factory();",
      "late.element.querySelector('.a');",
      "item.element.querySelector('.b');",
    ].join("\n");
    expect(lines(elementAbfrage(code))).toEqual([8, 9]);
  });

  test("trifft Wrapper-Methoden auf .element einer Kette ab dem Mount-Wrapper", () => {
    const code = [
      "const wrapper = mount(Section);",
      "expect(wrapper.element.isVisible()).toBe(true);",
      "expect(wrapper.find('.title').element.text()).toBe('x');",
      "expect(wrapper.findAll('li')[0]!.element.classes()).toContain('a');",
    ].join("\n");
    const hits = elementAbfrage(code);
    expect(lines(hits)).toEqual([2, 3, 4]);
    expect(hits[0].hinweis).toContain("Wrapper-Methode");
  });

  test("kein Treffer bei Wrapper-Abfragen, Kind-Wrappern, fremden Bezeichnern und DOM-Eigenschaften", () => {
    const code = [
      "const wrapper = mount(Section);",
      "wrapper.find('.a').exists();",
      "wrapper.find('.a').element.querySelector('.b');",
      "const item = wrapper.findAll('li')[0];",
      "item.element.querySelector('.c');",
      "const { container } = render(Section);",
      "container.querySelector('.d');",
      "expect(wrapper.element.textContent).toBe('x');",
      "expect(wrapper.element.getAttribute('dir')).toBe('rtl');",
      "// wrapper.element.querySelector('.e')",
      "const s = 'wrapper.element.isVisible()';",
      "other.element.text();",
    ].join("\n");
    expect(elementAbfrage(code)).toEqual([]);
  });

  test("querySelector ist kein Treffer, wenn ein Referenzport so abfragt; Wrapper-Methoden bleiben", () => {
    const code = [
      "const wrapper = mount(Glider);",
      "wrapper.element.querySelector('.featured');",
      "wrapper.element.isVisible();",
    ].join("\n");
    const referenz = "const wrapper = mount(Glider);\nwrapper.element.querySelectorAll('.dot');";
    expect(lines(elementAbfrage(code))).toEqual([2, 3]);
    expect(lines(elementAbfrage(code, [referenz]))).toEqual([3]);
  });
});

describe("test-utility-fremdimport (React-Ziel)", () => {
  test("trifft Test-Utilities aus dem Runner-Paket", () => {
    const code = [
      "import { render } from '@testing-library/react'",
      "import { act, describe, expect, it, vi } from 'vitest'",
      'import { waitFor as wait, screen } from "@jest/globals";',
    ].join("\n");
    const hits = testUtilityFremdimport(code);
    expect(lines(hits)).toEqual([2, 3]);
    expect(hits[0].hinweis).toContain("`act` aus 'vitest'");
    expect(hits[1].hinweis).toContain("`waitFor`, `screen`");
  });

  test("kein Treffer bei korrektem Paket, Typimporten, Kommentaren und anderen Namen", () => {
    const code = [
      "import { act, render, screen, waitFor, fireEvent } from '@testing-library/react'",
      "import { renderHook } from '@testing-library/react-hooks'",
      "import { describe, expect, it, vi } from 'vitest'",
      "import type { render } from 'vitest'",
      "import { type act, expect as e } from 'vitest'",
      "// import { act } from 'vitest'",
      "import { act } from 'react'",
      "import { actor } from 'vitest'",
    ].join("\n");
    expect(testUtilityFremdimport(code)).toEqual([]);
  });
});

describe("dispatch-ohne-bubbles (React-Ziel)", () => {
  test("trifft Ereignisse ohne bubbles auf RTL-Elementen, auch über eine Variable", () => {
    const code = [
      "const { container } = render(<Switch />)",
      "const event = new KeyboardEvent('keydown', { key: 'Enter' })",
      "container.querySelector('.ol-switch')!.dispatchEvent(event)",
      "screen.getByRole('button').dispatchEvent(new MouseEvent('click'))",
      "const input = container.querySelector('input')!",
      "input.dispatchEvent(new Event('change', { bubbles: false }))",
    ].join("\n");
    const hits = dispatchOhneBubbles(code);
    expect(lines(hits)).toEqual([3, 4, 6]);
    expect(hits[0].hinweis).toContain("new KeyboardEvent('keydown', …)");
  });

  test("kein Treffer mit bubbles, bei nicht aufsteigenden Typen und selbst erzeugten Empfängern", () => {
    const code = [
      "const { container } = render(<Switch />)",
      "const el = container.querySelector('.a')!",
      "el.dispatchEvent(new MouseEvent('click', { bubbles: true }))",
      "el.dispatchEvent(new Event('transitionend', init))",
      "el.dispatchEvent(new Event('x', { ...init }))",
      "el.dispatchEvent(new FocusEvent('focus'))",
      "el.dispatchEvent(new MouseEvent('mouseenter'))",
      "el.dispatchEvent(new Event(type))",
      "const target = document.createElement('div')",
      "target.dispatchEvent(new Event('dragstart'))",
      "window.dispatchEvent(new Event('resize'))",
      "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k' }))",
      "ref.current.dispatchEvent(new Event('click'))",
      "// container.dispatchEvent(new Event('click'))",
      "fireEvent.click(el)",
    ].join("\n");
    expect(dispatchOhneBubbles(code)).toEqual([]);
  });
});

describe("setup-global-ueberschrieben", () => {
  const SETUP = [
    "import { vi } from 'vitest';",
    "global.google = {",
    "  maps: {",
    "    Map: vi.fn().mockImplementation(() => ({})),",
    "    Marker: vi.fn(),",
    "    LatLng: vi.fn(),",
    "  } as any,",
    "};",
    "vi.stubGlobal('matchMedia', vi.fn());",
    "Object.defineProperty(window, 'config', { value: { api: '/x', debug: false } });",
  ].join("\n");

  let scaffold: string;
  beforeEach(() => {
    scaffold = fs.mkdtempSync(path.join(os.tmpdir(), "synth-muster-"));
    fs.mkdirSync(path.join(scaffold, "src/setup"), { recursive: true });
    fs.writeFileSync(path.join(scaffold, "src/setup/setup.ts"), SETUP);
    fs.writeFileSync(
      path.join(scaffold, "vitest.config.ts"),
      "export default { test: { setupFiles: ['./src/setup/setup.ts', './fehlt.ts'] } };\n",
    );
  });
  afterEach(() => fs.rmSync(scaffold, { recursive: true, force: true }));

  test("liest Globale mit Objektliteral aus den Setup-Dateien der Konfiguration", () => {
    const globals = setupGlobals(scaffold);
    expect([...globals.keys()].sort()).toEqual(["config", "google"]);
    expect([...globals.get("google")!.keys.get("maps")!.keys.keys()]).toEqual([
      "Map",
      "Marker",
      "LatLng",
    ]);
    expect(setupGlobals(path.join(scaffold, "src")).size).toBe(0);
  });

  test("trifft Überschreibungen, denen Schlüssel des Setups fehlen", () => {
    const globals = setupGlobals(scaffold);
    const code = [
      "beforeEach(() => {",
      '  vi.stubGlobal("google", {',
      "    maps: { LatLng: vi.fn() },",
      "  });",
      "});",
      "(globalThis as any).config = { api: '/y' };",
    ].join("\n");
    const hits = setupGlobalUeberschrieben(code, globals);
    expect(lines(hits)).toEqual([2, 6]);
    expect(hits[0].hinweis).toContain("maps.Map, maps.Marker");
    expect(hits[1].hinweis).toContain("(debug)");
  });

  test("kein Treffer bei vollständiger, gespreizter oder nicht ablesbarer Überschreibung", () => {
    const globals = setupGlobals(scaffold);
    const code = [
      "vi.stubGlobal('google', { maps: { Map: a, Marker: b, LatLng: c, Extra: d } });",
      "vi.stubGlobal('google', { ...google, maps: { ...google.maps, LatLng: c } });",
      "vi.stubGlobal('google', fakeGoogle);",
      "vi.stubGlobal('matchMedia', { matches: true });",
      "vi.stubGlobal('IntersectionObserver', { observe: vi.fn() });",
      "window.innerWidth = 500;",
      "window.config.api = '/z';",
      "// vi.stubGlobal('google', { maps: {} })",
    ].join("\n");
    expect(setupGlobalUeberschrieben(code, globals)).toEqual([]);
    expect(setupGlobalUeberschrieben("vi.stubGlobal('google', { maps: {} })", new Map())).toEqual(
      [],
    );
  });

  test("globalAssignments erkennt die drei Zuweisungsformen", () => {
    expect(globalAssignments(SETUP).map((entry) => entry.name)).toEqual([
      "google",
      "matchMedia",
      "config",
    ]);
  });
});

describe("setvalue-als-change (React-Ziel)", () => {
  const quelle = [
    "it('filtert', async () => {",
    "  const wrapper = mount(SelectMulti, { props: { options } });",
    '  await wrapper.find("input").setValue("Two");',
    "  expect(wrapper.findAll('li')).toHaveLength(1);",
    "});",
    "it('bestätigt', async () => {",
    "  const wrapper = mount(SelectMulti);",
    "  await wrapper.find('input').setValue('x');",
    "  await wrapper.find('input').trigger('change');",
    "});",
    "it('wählt', async () => {",
    "  await wrapper.find('select').setValue('b');",
    "  await wrapper.find('input[type=\"checkbox\"]').setValue(true);",
    "  await wrapper.findComponent(Field).setValue('c');",
    "});",
  ].join("\n");
  const port = (event: string) =>
    [
      "it('filtert', () => {",
      "  const { container } = render(<SelectMulti options={options} />);",
      `  fireEvent.${event}(container.querySelector("input")!, { target: { value: "Two" } });`,
      "});",
      "it('bestätigt', () => {",
      "  fireEvent.change(container.querySelector('input')!, { target: { value: 'x' } });",
      "});",
      "it('wählt', () => {",
      "  fireEvent.change(container.querySelector('select')!, { target: { value: 'b' } });",
      "});",
      "it('nur im Port', () => { fireEvent.change(el, { target: { value: 'y' } }); });",
    ].join("\n");

  test("trifft fireEvent.change im gleichnamigen Test, dessen Quelltest nur setValue auf eine Texteingabe ruft", () => {
    const hits = setvalueAlsChange(port("change"), quelle);
    expect(hits.map(({ signature, line }) => ({ signature, line }))).toEqual([
      { signature: "setvalue-als-change", line: 3 },
    ]);
    expect(hits[0].hinweis).toContain("Test „filtert“");
    expect(hits[0].hinweis).toContain("`fireEvent.input(el, { target: { value: x } })`");
  });

  test("kein Treffer bei fireEvent.input, trigger('change'), Auswahlfeldern, Schaltern und fremden Titeln", () => {
    expect(setvalueAlsChange(port("input"), quelle)).toEqual([]);
  });

  test("kein Treffer ohne Quelltest, bei mehrdeutigem Titel und bei Kommentaren oder Strings", () => {
    expect(setvalueAlsChange(port("change"), undefined)).toEqual([]);
    expect(setvalueAlsChange(port("change"), `${quelle}\nit('filtert', () => {});`)).toEqual([]);
    const kommentar =
      "it('filtert', () => {\n  // fireEvent.change(el)\n  const s = 'fireEvent.change(';\n});";
    expect(setvalueAlsChange(kommentar, quelle)).toEqual([]);
  });

  test("kein Treffer, wenn ein Referenzport selbst fireEvent.change verwendet", () => {
    const referenz = "it('a', () => { fireEvent.change(input, { target: { value: 'a' } }); });";
    expect(setvalueAlsChange(port("change"), quelle, [referenz])).toEqual([]);
    expect(setvalueAlsChange(port("change"), quelle, ["// fireEvent.change(x)"])).toHaveLength(1);
  });
});

describe("classname-split (React-Ziel)", () => {
  test("trifft className.split als Subjekt einer Assertion", () => {
    const code = [
      "expect(container.firstElementChild?.className.split(/\\s+/)).toEqual(['wd-gap']);",
      "expect(screen.getByRole('textbox').className.split(' ')).toEqual(['a', 'b']);",
      "expect(el.className?.split(' ')).toContain('a');",
    ].join("\n");
    const hits = classnameSplit(code);
    expect(lines(hits)).toEqual([1, 2, 3]);
    expect(hits[0]).toMatchObject({ signature: "classname-split" });
    expect(hits[0].hinweis).toContain("`Array.from(el.classList)`");
  });

  test("kein Treffer außerhalb von Assertions, bei classList, Strings und Kommentaren", () => {
    const code = [
      "const classes = el.className.split(' ');",
      "expect(Array.from(el.classList)).toEqual(['a']);",
      "expect(el.className).toBe('a b');",
      "expect(text.split(' ')).toHaveLength(2);",
      "// expect(el.className.split(' ')).toEqual([])",
      "const s = \"expect(el.className.split(' '))\";",
    ].join("\n");
    expect(classnameSplit(code)).toEqual([]);
  });

  test("kein Treffer, wenn ein Referenzport dieselbe Form verwendet", () => {
    const code = "expect(el.className.split(' ')).toEqual(['a']);";
    expect(classnameSplit(code, ["expect(root.className.split(' ')).toContain('b');"])).toEqual([]);
    expect(classnameSplit(code, ["const c = root.className.split(' ');"])).toHaveLength(1);
  });
});

describe("vue-text-vorfahr (Vue-Ziel)", () => {
  test("trifft find über text()/textContent ohne Einschränkung und filter in einer Assertion", () => {
    const code = [
      "const a = wrapper.findAll('*').find((element) => element.text() === 'NaoBTC');",
      'const b = wrapper.findAll("*").find(element => element.element.textContent === "Loading");',
      "expect(wrapper.findAll('*').filter((w) => w.text() === 'x')).toHaveLength(1);",
    ].join("\n");
    const hits = vueTextVorfahr(code);
    expect(lines(hits)).toEqual([1, 2, 3]);
    expect(hits[0]).toMatchObject({ signature: "vue-text-vorfahr" });
    expect(hits[0].hinweis).toContain("innerste Element");
  });

  test("kein Treffer bei Einschränkung auf das innerste Element", () => {
    const code = [
      "const a = wrapper.findAll('*').find((element) =>",
      "  Array.from(element.element.childNodes).some(",
      "    (node) => node.nodeType === Node.TEXT_NODE && node.textContent === text));",
      "const b = wrapper.findAll('*').find((w) => w.element.children.length === 0 && w.text() === 'x');",
      "const c = wrapper.findAll('*').find((w) => w.element.childElementCount === 0 && w.text() === 'x');",
    ].join("\n");
    expect(vueTextVorfahr(code)).toEqual([]);
  });

  test("kein Treffer bei some, filter außerhalb von Assertions, anderen Selektoren und Vergleichen", () => {
    const code = [
      "expect(wrapper.findAll('*').some((element) => element.text() === String(n))).toBe(true);",
      "const own = wrapper.findAll('*').filter((w) => w.text() === 'x');",
      "const d = wrapper.findAll('button').find((w) => w.text() === 'OK');",
      "const e = wrapper.findAll('*').find((w) => w.text().includes('OK'));",
      "const f = wrapper.findAll('*').find((w) => w.attributes('id') === 'a');",
      "// wrapper.findAll('*').find((w) => w.text() === 'x')",
    ].join("\n");
    expect(vueTextVorfahr(code)).toEqual([]);
  });

  test("kein Treffer, wenn ein Referenzport dieselbe Form verwendet", () => {
    const code = "const m = wrapper.findAll('*').find((node) => node.text() === text);";
    expect(vueTextVorfahr(code, [code])).toEqual([]);
    expect(vueTextVorfahr(code, ["wrapper.findAll('*')"])).toHaveLength(1);
  });
});

describe("text-ohne-trim (Vue-Ziel)", () => {
  // Belegfall italia Progress: Suche nach dem Element mit eigenem Textknoten „25%“.
  const italia = [
    "const label = wrapper.findAll('*').find((element) =>",
    "  Array.from(element.element.childNodes).some(",
    "    (node) => node.nodeType === Node.TEXT_NODE && node.textContent === '25%',",
    "  ),",
    ");",
  ].join("\n");

  test("trifft den exakten Vergleich eines Textknotens im Durchlauf über childNodes", () => {
    const hits = textOhneTrim(italia);
    expect(lines(hits)).toEqual([3]);
    expect(hits[0].signature).toBe("text-ohne-trim");
    expect(hits[0].hinweis).toContain("replace(/\\s+/g, ' ').trim()");
    expect(
      lines(
        textOhneTrim(
          'const hit = Array.from(el.childNodes).find((node) => node.nodeValue == "Save");\n' +
            "const all = root.querySelectorAll('*');\n" +
            "const other = Array.from(wrapper.element.querySelectorAll('*')).filter(\n" +
            "  (el) => el.textContent === 'Open',\n);",
        ),
      ),
    ).toEqual([1, 4]);
  });

  test("kein Treffer mit Normalisierung, bei text(), ohne Durchlauf und bei Literal mit Leerraum", () => {
    for (const code of [
      "Array.from(el.childNodes).some((node) => node.textContent?.trim() === '25%')",
      "Array.from(el.childNodes).some((n) => (n.textContent ?? '').replace(/\\s+/g, ' ').trim() === '25%')",
      "wrapper.findAll('*').find((w) => w.text() === '25%')",
      "expect(wrapper.element.textContent).toBe('25%')",
      "if (el.textContent === '25%') done()",
      "Array.from(el.childNodes).some((node) => node.textContent === ' 25% ')",
      "Array.from(el.childNodes).some((node) => node.textContent === '')",
      "Array.from(el.childNodes).some((node) => node.textContent === `${value}%`)",
      "// Array.from(el.childNodes).some((node) => node.textContent === '25%')",
      "wrapper.findAll('li').find((w) => w.element.textContent === 'A')",
    ])
      expect(textOhneTrim(code), code).toEqual([]);
  });

  test("kein Treffer, wenn ein Referenzport dieselbe Form verwendet", () => {
    expect(textOhneTrim(italia, [italia])).toEqual([]);
    expect(textOhneTrim(italia, ["wrapper.findAll('*')"])).toHaveLength(1);
  });
});

describe("farbe-literal", () => {
  test("Farbliterale: nur Hex; rgb() und Farbnamen gibt jsdom unverändert zurück", () => {
    for (const value of ["#903", "#FFAA00", "#ffaa0080", " #fa5252 "])
      expect(istFarbliteral(value), value).toBe(true);
    for (const value of ["rgb(153, 0, 51)", "#12", "#ggg", "red", "navy", "", "transparent"])
      expect(istFarbliteral(value), value).toBe(false);
  });

  test("trifft Stilfarben gegen Hex-Literale (Belegfall ColorBlock)", () => {
    const code = [
      "expect(",
      "  (wrapper.find('.sample-color-block').element as HTMLElement).style.color,",
      ").toBe('#903');",
      "expect(el.style.backgroundColor).toEqual('#F00');",
      'expect(getComputedStyle(el).borderTopColor).toBe("#ff0000");',
      "expect(el.style.getPropertyValue('background-color')).toBe('#fff');",
      "expect(el?.style?.color).toStrictEqual('#000080');",
    ].join("\n");
    const hits = farbeLiteral(code);
    expect(lines(hits)).toEqual([1, 4, 5, 6, 7]);
    expect(hits[0].signature).toBe("farbe-literal");
    expect(hits[0].hinweis).toContain("probe.style.color");
  });

  test("trifft den Vergleich mit einem Wert, der nicht aus einem Stil gelesen ist (Belegfall Deadlink Modal)", () => {
    const code = [
      "const borderColor = theme.colors.error[5];",
      "const dialog = document.querySelector<HTMLElement>('[role=\"dialog\"]');",
      "expect(dialog?.style.borderColor).toBe(borderColor);",
      "expect(dialog?.style.color).toBe(props.color);",
    ].join("\n");
    expect(lines(farbeLiteral(code))).toEqual([3, 4]);
    expect(
      lines(
        farbeLiteral(
          "const props = { color: '#903' };\nconst c = '#fff';\n" +
            "expect(el.style.color).toBe(props.color);\nexpect(el.style.color).toBe(c);",
        ),
      ),
    ).toEqual([3, 4]);
  });

  test("kein Treffer bei rgb(), normalisierter Erwartung, anderen Eigenschaften, Matchern und .not", () => {
    for (const code of [
      "expect(el.style.color).toBe('rgb(153, 0, 51)')",
      "expect(el.style.color).toBe('')",
      "expect(el.style.color).toBe(probe.style.color)",
      "const erwartet = probe.style.color;\nexpect(el.style.color).toBe(erwartet)",
      "const erwartet = getComputedStyle(probe).color;\nexpect(el.style.color).toBe(erwartet)",
      "const leer = '';\nexpect(el.style.color).toBe(leer)",
      // Belegfall nusr Button: jsdom gibt den Farbnamen unverändert zurück.
      "expect(button.style.color).toEqual('red')",
      "const farbe = 'red';\nexpect(el.style.color).toBe(farbe)",
      "const props = { color: 'red', size: 2 };\nexpect(el.style.color).toBe(props.color)",
      "expect(el.style.width).toBe('#903')",
      "expect(el.style.display).toBe('red')",
      "expect(el.style.color).not.toBe('#903')",
      "expect(el.style.color).toContain('#903')",
      "expect(el.style.color).toBeUndefined()",
      "expect(el.style.color).toBe(undefined)",
      "expect(el.style.color).toBe(normalize('#903'))",
      "expect(props.color).toBe('#903')",
      "expect(el.getAttribute('color')).toBe('#903')",
      "// expect(el.style.color).toBe('#903')",
    ])
      expect(farbeLiteral(code), code).toEqual([]);
  });

  test("kein Treffer, wenn ein Referenzport dieselbe Form verwendet", () => {
    const code = "expect(el.style.color).toBe('#903')";
    expect(farbeLiteral(code, ["expect(node.style.backgroundColor).toBe('#f00')"])).toEqual([]);
    expect(farbeLiteral(code, ["expect(node.style.width).toBe('1px')"])).toHaveLength(1);
  });
});

describe("fireevent-ereignisinstanz (React-Ziel)", () => {
  test("trifft eine Ereignisinstanz als zweites Argument (Belegfall Onion-L switch)", () => {
    const code = [
      "const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });",
      "fireEvent.keyDown(container.querySelector('.ol-switch')!, event);",
      "expect(event.defaultPrevented).toBe(true);",
      "fireEvent.click(button, new MouseEvent('click', { bubbles: true }));",
    ].join("\n");
    const hits = fireeventEreignisinstanz(code);
    expect(lines(hits)).toEqual([2, 4]);
    expect(hits[0].signature).toBe("fireevent-ereignisinstanz");
    expect(hits[0].hinweis).toContain("createEvent.keyDown(el, init)");
    expect(hits[0].hinweis).toContain("KeyboardEvent");
  });

  test("kein Treffer bei Init-Objekt, direktem fireEvent(el, event) und fremden Variablen", () => {
    for (const code of [
      "fireEvent.keyDown(el, { key: 'Enter' })",
      "fireEvent.click(el)",
      "const event = new KeyboardEvent('keydown');\nfireEvent(el, event)",
      "const event = createEvent.keyDown(el, { key: 'Enter' });\nfireEvent(el, event)",
      "const init = { key: 'Enter' };\nfireEvent.keyDown(el, init)",
      "const event = new KeyboardEvent('keydown');\nel.dispatchEvent(event)",
      "const event = new Date();\nfireEvent.keyDown(el, event)",
      "// fireEvent.keyDown(el, new KeyboardEvent('keydown'))",
      "userEvent.keyboard(el, new KeyboardEvent('keydown'))",
    ])
      expect(fireeventEreignisinstanz(code), code).toEqual([]);
  });
});

describe("synthPortMuster", () => {
  test("Signaturen v4: text-ohne-trim nur im Vue-Ziel, fireevent-ereignisinstanz nur im React-Ziel", () => {
    const all = OPTIONAL_TESTCODE_SIGNATURES;
    const text = "Array.from(el.childNodes).some((node) => node.textContent === '25%');";
    const farbe = "expect(el.style.color).toBe('#903');";
    const ereignis = "fireEvent.keyDown(el, new KeyboardEvent('keydown'));";
    const code = [text, farbe, ereignis].join("\n");
    expect(synthPortMuster(code, "vue", all).map((hit) => hit.signature)).toEqual([
      "text-ohne-trim",
      "farbe-literal",
    ]);
    expect(synthPortMuster(code, "react", all).map((hit) => hit.signature)).toEqual([
      "farbe-literal",
      "fireevent-ereignisinstanz",
    ]);
    expect(synthPortMuster(code, "vue", ["element-abfrage"])).toEqual([]);
  });

  test("neue Signaturen: nur für ihr Ziel, setvalue-als-change nur mit Quelltest", () => {
    const quelle = "it('a', async () => { await wrapper.find('input').setValue('x'); });";
    const react =
      "it('a', () => {\n  fireEvent.change(input, { target: { value: 'x' } });\n" +
      "  expect(input.className.split(' ')).toEqual(['a']);\n});";
    const vue = "const m = wrapper.findAll('*').find((node) => node.text() === 'x');";
    const all = OPTIONAL_TESTCODE_SIGNATURES;
    expect(
      synthPortMuster(react, "react", all, { quelltest: quelle }).map((hit) => hit.signature),
    ).toEqual(["setvalue-als-change", "classname-split"]);
    expect(synthPortMuster(react, "react", all).map((hit) => hit.signature)).toEqual([
      "classname-split",
    ]);
    expect(synthPortMuster(react, "vue", all, { quelltest: quelle })).toEqual([]);
    expect(synthPortMuster(vue, "vue", all).map((hit) => hit.signature)).toEqual([
      "vue-text-vorfahr",
    ]);
    expect(synthPortMuster(vue, "react", all)).toEqual([]);
    expect(synthPortMuster(vue, "vue", ["element-abfrage"])).toEqual([]);
  });

  const vueCode = "const w = mount(A, { props: { children: 'x' } });\nw.element.isVisible();";
  const reactCode =
    "import { act } from 'vitest';\nconst { container } = render(<A />);\ncontainer.dispatchEvent(new Event('click'));";

  test("wertet Vue- und React-Signaturen nur für das jeweilige Ziel", () => {
    const all = OPTIONAL_TESTCODE_SIGNATURES;
    expect(synthPortMuster(vueCode, "vue", all).map((hit) => hit.signature)).toEqual([
      "children-als-prop",
      "element-abfrage",
    ]);
    expect(synthPortMuster(vueCode, "react", all)).toEqual([]);
    expect(synthPortMuster(reactCode, "react", all).map((hit) => hit.signature)).toEqual([
      "test-utility-fremdimport",
      "dispatch-ohne-bubbles",
    ]);
    expect(synthPortMuster(reactCode, "vue", all)).toEqual([]);
  });

  test("nur angeforderte Signaturen zählen", () => {
    expect(synthPortMuster(vueCode, "vue", [])).toEqual([]);
    expect(synthPortMuster(vueCode, "vue", ["matcher-fehlt"])).toEqual([]);
    expect(
      synthPortMuster(vueCode, "vue", ["element-abfrage"]).map((hit) => hit.signature),
    ).toEqual(["element-abfrage"]);
  });
});
