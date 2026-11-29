import { describe, expect, test } from "vitest";
import {
  classifyTestFailure,
  nichtRegistrierteMatcher,
  testcodeSignature,
  unbestehbareTestmuster,
} from "./testcode-signatures.js";

// Meldungen aus den C2-Läufen der Seals sealed-gates-v4/-v5 (ergebnis.json der C2-Testcode-Analyse).
const GOOGLE_SPEC = `
import { render } from "@testing-library/react";
import { Marker } from "../Marker";
describe("Marker", () => {
  let mockMap: google.maps.Map;
  let mockApi: typeof google.maps;
  beforeEach(() => {
    mockApi = google.maps;
  });
  it("renders", () => {
    render(<Marker map={mockMap} api={mockApi} />);
  });
});
`;

const DEV_SPEC = `
import { renderHook } from "@testing-library/react";
import { useAtomsSnapshot } from "../../src/utils/useAtomsSnapshot";
it("works in dev", () => {
  __DEV__ = true;
  const { result } = renderHook(() => useAtomsSnapshot());
  expect(result.current).toBeDefined();
});
`;

const PLAYWRIGHT_SPEC = `
import { test, expect } from 'vitest'
interface Page { on(event: string, handler: () => void): void; goto(url: string): Promise<void> }
interface Browser { newContext(): Promise<unknown> }
declare module 'vitest' {
  interface TestContext { page: Page; browser: Browser }
}
test('Vidle component', async ({ page }) => {
  page.on('console', () => {})
  await page.goto('/')
})
test('Simulate synchronization', async ({ browser }) => {
  const context = await browser.newContext()
  expect(context).toBeDefined()
})
`;

describe("classifyTestFailure: harte Testcode-Signaturen", () => {
  test("ReferenceError auf einem im Testmodul nicht deklarierten Global", () => {
    expect(classifyTestFailure("ReferenceError: google is not defined", GOOGLE_SPEC)).toBe(
      "testcode",
    );
    expect(classifyTestFailure("ReferenceError: __DEV__ is not defined", DEV_SPEC)).toBe(
      "testcode",
    );
    expect(
      classifyTestFailure(
        "ReferenceError: fetchMock is not defined",
        "it('x', () => { fetchMock.mockResponseOnce('{}') })",
      ),
    ).toBe("testcode");
  });

  test("Invalid Chai property", () => {
    expect(classifyTestFailure("Error: Invalid Chai property: toHaveTextContent")).toBe("testcode");
  });

  test("ENOENT", () => {
    expect(
      classifyTestFailure(
        "Error: ENOENT: no such file or directory, open '/home/ubuntu/ma-data/masterarbeit/work/framework-prepare-gates-v4/vue-to-react/bundle/test/fixture.png'",
      ),
    ).toBe("testcode");
  });

  test("document/window is not defined", () => {
    expect(classifyTestFailure("ReferenceError: document is not defined")).toBe("testcode");
    expect(classifyTestFailure("ReferenceError: window is not defined", "")).toBe("testcode");
  });

  test("jsdom: nicht implementierte DOM-Methode", () => {
    expect(classifyTestFailure("Error: scrollTo does not exist")).toBe("testcode");
    expect(
      classifyTestFailure("Error: Not implemented: HTMLFormElement.prototype.requestSubmit"),
    ).toBe("testcode");
  });

  test("vi.mock-Factory-Fehler", () => {
    expect(
      classifyTestFailure(
        'Error: [vitest] No "useRouter" export is defined on the "vue-router" mock. Did you forget to return it from "vi.mock"?',
      ),
    ).toBe("testcode");
  });

  test("TypeError auf einem nie bereitgestellten Fixture-Parameter", () => {
    expect(
      classifyTestFailure(
        "TypeError: Cannot read properties of undefined (reading 'on')",
        PLAYWRIGHT_SPEC,
      ),
    ).toBe("testcode");
    expect(
      classifyTestFailure(
        "TypeError: Cannot read properties of undefined (reading 'newContext')",
        PLAYWRIGHT_SPEC,
      ),
    ).toBe("testcode");
  });

  test("Timeout nur mit Assertion-Information", () => {
    expect(classifyTestFailure("Error: Test timed out in 5000ms.", "", { assertionCalls: 0 })).toBe(
      "testcode",
    );
    expect(classifyTestFailure("Error: Test timed out in 5000ms.", "")).toBe("unklar");
    expect(classifyTestFailure("Error: Test timed out in 5000ms.", "", { assertionCalls: 2 })).toBe(
      "unklar",
    );
  });

  test("Signaturname für die Diagnose", () => {
    expect(testcodeSignature("ReferenceError: google is not defined", GOOGLE_SPEC)).toBe(
      "global-fehlt (google)",
    );
  });
});

describe("classifyTestFailure: keine Testcode-Signatur", () => {
  test("Assertion-Fehlschläge zählen als Implementierung", () => {
    expect(
      classifyTestFailure("AssertionError: expected false to be true // Object.is equality"),
    ).toBe("impl");
    expect(classifyTestFailure("AssertionError: expected 'DIV' to be 'SECTION'")).toBe("impl");
    expect(
      classifyTestFailure(
        'TestingLibraryElementError: Unable to find an element by: [data-testid="lottie"]',
      ),
    ).toBe("impl");
    expect(
      classifyTestFailure('Error: Unable to find an element by: [data-testid="frame-count"]'),
    ).toBe("impl");
    expect(classifyTestFailure("Error: Cannot call trigger on an empty DOMWrapper.")).toBe("impl");
  });

  test("TypeError auf dem Rückgabewert von render/mount ist kein Testcode", () => {
    const code = `
import { mount } from "@vue/test-utils";
import Avatar from "../Avatar.vue";
it("x", () => {
  const wrapper = mount(Avatar);
  wrapper.vm.open();
  const el = wrapper.element.querySelector("img");
  expect(el.getAttribute("src")).toBe("a.png");
});`;
    expect(
      classifyTestFailure("TypeError: Cannot read properties of undefined (reading 'open')", code),
    ).not.toBe("testcode");
    expect(
      classifyTestFailure(
        "TypeError: Cannot read properties of null (reading 'getAttribute')",
        code,
      ),
    ).not.toBe("testcode");
    expect(
      classifyTestFailure(
        "TypeError: Cannot destructure property 'save' of '__vite_ssr_import_1__.useLayoutStorage(...)' as it is undefined.",
        code,
      ),
    ).not.toBe("testcode");
  });

  test("ReferenceError auf einer deklarierten, importierten oder bereitgestellten Bindung", () => {
    expect(
      classifyTestFailure(
        "ReferenceError: helper is not defined",
        "import { helper } from './helper';\nit('x', () => helper())",
      ),
    ).toBe("unklar");
    expect(
      classifyTestFailure(
        "ReferenceError: google is not defined",
        "vi.stubGlobal('google', {});\nit('x', () => google.maps)",
      ),
    ).toBe("unklar");
    expect(
      classifyTestFailure(
        "ReferenceError: google is not defined",
        "globalThis.google = {} as any;\nit('x', () => google.maps)",
      ),
    ).toBe("unklar");
  });

  test("ReferenceError auf einem Namen, den der Test nicht verwendet, stammt nicht sicher aus dem Test", () => {
    expect(
      classifyTestFailure("ReferenceError: google is not defined", "it('x', () => render(Map))"),
    ).toBe("unklar");
    expect(classifyTestFailure("ReferenceError: google is not defined")).toBe("unklar");
  });

  test("declare erzeugt keine Laufzeitbindung", () => {
    expect(
      classifyTestFailure(
        "ReferenceError: __DEV__ is not defined",
        "declare const __DEV__: boolean;\nit('x', () => { __DEV__ = true })",
      ),
    ).toBe("testcode");
  });

  test("Automock-Fehler bleiben unklar, weil die Form des Mocks vom gestubbten Export abhängt", () => {
    expect(
      classifyTestFailure(
        "TypeError: mockedUseScript.mockImplementation is not a function",
        "import useScript from './hook';\nvi.mock('./hook');\nconst mockedUseScript = useScript as Mock;\nit('x', () => { mockedUseScript.mockImplementation(() => 1) })",
      ),
    ).toBe("unklar");
  });

  test("Fixture-Regel greift nicht bei test.extend oder fremden Empfängern", () => {
    const extended = `const it2 = test.extend({ page: async ({}, use) => use({}) });\n${PLAYWRIGHT_SPEC}`;
    expect(
      classifyTestFailure(
        "TypeError: Cannot read properties of undefined (reading 'on')",
        extended,
      ),
    ).toBe("unklar");
    const mixed = `${PLAYWRIGHT_SPEC}\nit('y', () => { const w = mount(C); w.on('x') })`;
    expect(
      classifyTestFailure("TypeError: Cannot read properties of undefined (reading 'on')", mixed),
    ).toBe("unklar");
  });

  test("spyOn auf einer fehlenden Stub-Methode ist keine jsdom-Signatur", () => {
    expect(classifyTestFailure("Error: fetchUser does not exist")).toBe("unklar");
  });
});

describe("done-Callback und Vue-mount-ref", () => {
  test("Laufzeitsignatur: Vitest verwirft den Jest-done-Callback", () => {
    expect(testcodeSignature("Error: done() callback is deprecated, use promise instead")).toBe(
      "done-callback",
    );
  });

  test("statisch: aufgerufener oder weitergereichter done-Parameter", () => {
    const code = [
      "it('ruft', (done) => { expect(1).toBe(1); done(); });",
      "test('reicht weiter', function (cb) { setTimeout(cb, 10); });",
      "beforeEach((done) => { done.fail('x'); });",
    ].join("\n");
    expect(unbestehbareTestmuster(code, "react").map((hit) => [hit.signature, hit.line])).toEqual([
      ["done-callback", 1],
      ["done-callback", 2],
      ["done-callback", 3],
    ]);
  });

  test("statisch: Kontextzugriff, Fixtures und each bleiben unberührt", () => {
    const code = [
      "it('kontext', (ctx) => { ctx.skip(); });",
      "it('fixture', ({ task }) => { expect(task).toBeDefined(); });",
      "it.each([1])('each %i', (n) => { expect(n).toBe(1); });",
      "it('async', async () => { await Promise.resolve(); });",
    ].join("\n");
    expect(unbestehbareTestmuster(code, "react")).toEqual([]);
  });

  test("statisch: ref in attrs/props von mount nur im Vue-Ziel", () => {
    const code = [
      "const setRef = vi.fn();",
      "mount(Plyr, { attrs: { ref: setRef } });",
      "shallowMount(Plyr, { props: { ref } });",
      "mount(Plyr, { attrs: { id: 'x' }, props: { source } });",
    ].join("\n");
    expect(unbestehbareTestmuster(code, "vue").map((hit) => [hit.signature, hit.line])).toEqual([
      ["vue-mount-ref", 2],
      ["vue-mount-ref", 3],
    ]);
    expect(unbestehbareTestmuster(code, "react")).toEqual([]);
  });
});

describe("kein-spy (nur auf Anforderung)", () => {
  const extra = { extraSignatures: ["kein-spy"] as const };

  test("Assertion auf etwas, das kein Mock ist, in beiden Meldungsformen", () => {
    for (const message of [
      "TypeError: [Function useDroppable] is not a spy or a call to a spy!",
      "TypeError: undefined is not a spy or a call to a spy!",
      "Matcher error: received value must be a mock or spy function",
    ])
      expect(testcodeSignature(message, undefined, extra), message).toBe("kein-spy");
  });

  test("gescheiterte Assertionen auf echten Spies und andere Fehler bleiben unberührt", () => {
    for (const message of [
      'AssertionError: expected "spy" to be called 1 times, but got 0 times',
      "AssertionError: expected \"spy\" to be called with arguments: [ 'a' ]",
      "TypeError: onClose is not a function",
    ])
      expect(testcodeSignature(message, "", extra), message).toBeNull();
  });

  test("ohne Anforderung und mit anderer Anforderung kein Treffer", () => {
    const message = "TypeError: [Function x] is not a spy or a call to a spy!";
    expect(testcodeSignature(message)).toBeNull();
    expect(testcodeSignature(message, "", { extraSignatures: ["matcher-fehlt"] })).toBeNull();
  });
});

describe("farbe-literal zur Laufzeit (nur auf Anforderung)", () => {
  const extra = { extraSignatures: ["farbe-literal"] as const };
  const stil = "expect(el.style.color).toBe('#903')";

  test("dieselbe Farbe in jsdom-Form und als Hex-Wert, in beiden Richtungen", () => {
    for (const message of [
      "AssertionError: expected 'rgb(153, 0, 51)' to be '#903' // Object.is equality",
      "AssertionError: expected '#990033' to be 'rgb(153, 0, 51)' // Object.is equality",
      "AssertionError: expected 'rgb(255, 0, 0)' to equal '#F00'",
      "AssertionError: expected 'rgba(255, 0, 0, 0.5)' to deeply equal '#ff000080'",
      "AssertionError: expected 'rgb(250, 82, 82)' to be '#fa5252' // Object.is equality\n    at x",
    ])
      expect(testcodeSignature(message, stil, extra), message).toBe("farbe-literal");
  });

  test("kein Treffer bei anderer Farbe, ohne Stilzugriff in der Datei und bei anderen Werten", () => {
    for (const message of [
      "AssertionError: expected 'rgb(153, 0, 51)' to be '#904' // Object.is equality",
      "AssertionError: expected 'rgb(0, 0, 0)' to be 'red'",
      // jsdom lässt Farbnamen unverändert: ein rgb-Wert stammt dann aus der Lösung.
      "AssertionError: expected 'rgb(255, 0, 0)' to be 'red'",
      "AssertionError: expected 'rgb(153, 0, 51)' to be 'rgb(153, 0, 52)'",
      "AssertionError: expected '' to be '#903' // Object.is equality",
      "AssertionError: expected undefined to be '#903' // Object.is equality",
      "AssertionError: expected '#903' to be '#990033'",
      "AssertionError: expected 'rgb(153, 0, 51)' to contain '#903'",
    ])
      expect(testcodeSignature(message, stil, extra), message).toBeNull();
    const message = "AssertionError: expected 'rgb(153, 0, 51)' to be '#903' // Object.is equality";
    expect(testcodeSignature(message, "expect(format(color)).toBe('#903')", extra)).toBeNull();
    expect(testcodeSignature(message, undefined, extra)).toBeNull();
  });

  test("ohne Anforderung keine Signatur", () => {
    const message = "AssertionError: expected 'rgb(153, 0, 51)' to be '#903' // Object.is equality";
    expect(testcodeSignature(message, stil)).toBeNull();
    expect(testcodeSignature(message, stil, { extraSignatures: ["kein-spy"] })).toBeNull();
  });
});

describe("spyon-existiert-nicht (nur auf Anforderung)", () => {
  const extra = { extraSignatures: ["spyon-existiert-nicht"] as const };
  const message = "Error: arrayBuffer does not exist";

  test("Spy auf einer Methode, die das Umgebungsobjekt nicht hat (Belegfall pmbstyle File)", () => {
    const code =
      "const file = new File([], 'custom.js');\nvi.spyOn(file, 'arrayBuffer').mockResolvedValue(buffer);";
    expect(testcodeSignature(message, code, extra)).toBe("spyon-existiert-nicht");
    for (const [text, test] of [
      ["Error: requestIdleCallback does not exist", "vi.spyOn(window, 'requestIdleCallback')"],
      ["Error: getBBox does not exist", "vi.spyOn(SVGElement.prototype, 'getBBox')"],
      [
        "Error: play does not exist",
        "const audio = document.createElement('audio');\njest.spyOn(audio, 'play')",
      ],
      [
        "Cannot spy the write property because it is not a function; undefined given instead",
        "vi.spyOn(navigator.clipboard, 'write')",
      ],
    ])
      expect(testcodeSignature(text, test, extra), text).toBe("spyon-existiert-nicht");
  });

  test("kein Treffer bei Spy auf Projektobjekten, anderer Methode und ohne Testcode", () => {
    for (const code of [
      "const api = useApi();\nvi.spyOn(api, 'arrayBuffer')",
      "vi.spyOn(wrapper.vm, 'arrayBuffer')",
      "import * as helpers from '../helpers';\nvi.spyOn(helpers, 'arrayBuffer')",
      "const file = new File([], 'a');\nvi.spyOn(file, 'text')",
      "const file = new Upload();\nvi.spyOn(file, 'arrayBuffer')",
      "// vi.spyOn(window, 'arrayBuffer')",
    ])
      expect(testcodeSignature(message, code, extra), code).toBeNull();
    expect(testcodeSignature(message, undefined, extra)).toBeNull();
    expect(
      testcodeSignature("Error: user does not exist in store", "vi.spyOn(window, 'user')", extra),
    ).toBeNull();
    expect(
      testcodeSignature(
        "AssertionError: arrayBuffer does not exist",
        "vi.spyOn(window, 'arrayBuffer')",
        extra,
      ),
    ).toBeNull();
  });

  test("bestehende Signatur jsdom-nicht-implementiert behält Vorrang; ohne Anforderung keine Signatur", () => {
    expect(
      testcodeSignature("Error: scrollTo does not exist", "vi.spyOn(window, 'scrollTo')", extra),
    ).toBe("jsdom-nicht-implementiert");
    expect(testcodeSignature(message, "vi.spyOn(window, 'arrayBuffer')")).toBeNull();
  });
});

describe("matcher-fehlt (nur auf Anforderung)", () => {
  const extra = { extraSignatures: ["matcher-fehlt"] as const };

  test("unbekannter Matcher in allen Meldungsformen", () => {
    for (const message of [
      "Error: Invalid Chai property: toHaveAttribute",
      "Invalid Chai property: toHaveValue",
      "Error:\nInvalid Chai property: toHaveStyle\n    at x",
      "TypeError: expect(...).toHaveStyle is not a function",
      "TypeError: expect(...).not.toBeInTheDocument is not a function",
    ])
      expect(testcodeSignature(message, undefined, extra), message).toBe("matcher-fehlt");
  });

  test("andere Fehler und Funktionsaufrufe außerhalb von expect bleiben unberührt", () => {
    expect(
      testcodeSignature("TypeError: wrapper.setProps is not a function", "", extra),
    ).toBeNull();
    expect(testcodeSignature("AssertionError: expected 1 to be 2", "", extra)).toBeNull();
    expect(testcodeSignature("ReferenceError: document is not defined", "", extra)).toBe(
      "umgebung-ohne-dom (document)",
    );
  });

  test("ohne Anforderung gilt das bisherige Verhalten", () => {
    expect(testcodeSignature("Error: Invalid Chai property: toHaveAttribute")).toBe(
      "matcher-nicht-registriert",
    );
    expect(testcodeSignature("Invalid Chai property: toHaveValue")).toBeNull();
    expect(testcodeSignature("TypeError: expect(...).toHaveStyle is not a function")).toBeNull();
    expect(classifyTestFailure("TypeError: expect(...).toHaveStyle is not a function")).toBe(
      "unklar",
    );
  });

  test("statisch: jest-dom-Matcher ohne Registrierung in der Datei, mit Testtitel", () => {
    const code = [
      "import { render, screen } from '@testing-library/react'",
      "it('prüft das Attribut', () => {",
      "  expect(screen.getByRole('textbox')).toHaveAttribute('type', 'text')",
      "})",
      "it('prüft die Klasse direkt', () => {",
      "  expect(screen.getByRole('textbox').className).toBe('a')",
      "})",
      "test('prüft den Wert', () => {",
      "  // expect(x).toHaveStyle({})",
      "  expect(screen.getByRole('textbox')).not.toHaveValue('1')",
      "})",
    ].join("\n");
    const hits = nichtRegistrierteMatcher(code);
    expect(hits.map(({ signature, line, title }) => ({ signature, line, title }))).toEqual([
      { signature: "matcher-fehlt", line: 3, title: "prüft das Attribut" },
      { signature: "matcher-fehlt", line: 10, title: "prüft den Wert" },
    ]);
    expect(hits[0].hinweis).toContain("toHaveAttribute");
  });

  test("statisch: eigener jest-dom-Import oder eigenes expect.extend genügt", () => {
    const body = "it('a', () => { expect(el).toHaveAttribute('type', 'text') })\n";
    expect(nichtRegistrierteMatcher(`import '@testing-library/jest-dom'\n${body}`)).toEqual([]);
    expect(
      nichtRegistrierteMatcher(
        `expect.extend({ toHaveAttribute() { return { pass: true } } })\n${body}`,
      ),
    ).toEqual([]);
    expect(nichtRegistrierteMatcher("it('a', () => { expect(1).toBe(1) })\n")).toEqual([]);
  });
});
