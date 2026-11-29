import { describe, expect, test } from "vitest";
import {
  leseNichtPortierbar,
  NICHT_PORTIERBAR_GRUENDE,
  nichtPortierbarFehlertext,
  pflichtmeldungBlock,
  type Pflichtmeldung,
} from "./nicht-portierbar.js";

const SOURCE = [
  "describe('useThing', () => {",
  "  it('returns the value', () => { expect(a).toBe(1); });",
  "  it('emits \"change\" on update', () => { expect(b).toBe(2); });",
  "  it('rerenders with new deps', () => { expect(c).toBe(3); });",
  "});",
  "",
].join("\n");

const ported = (markers: string[], titles: string[]) =>
  [
    ...markers,
    "describe('useThing', () => {",
    ...titles.map((title) => `  it('${title}', () => { expect(1).toBe(1); });`),
    "});",
    "",
  ].join("\n");

describe("leseNichtPortierbar", () => {
  test("ohne Meldezeilen bleibt der Quelltest unverändert", () => {
    const result = leseNichtPortierbar(ported([], ["returns the value"]), SOURCE);
    expect(result).toMatchObject({
      entries: [],
      errors: [],
      remainingSource: SOURCE,
      remainingTests: 3,
      sourceTests: 3,
      shareHigh: false,
    });
  });

  test("gültige Meldung: Test entfällt aus dem Quelltest-Bezug", () => {
    const result = leseNichtPortierbar(
      ported(
        ['// NICHT-PORTIERBAR: "rerenders with new deps" — rerender-nicht-reaktiv'],
        ["returns the value", 'emits "change" on update'],
      ),
      SOURCE,
    );
    expect(result.errors).toEqual([]);
    expect(result.entries).toEqual([
      { title: "rerenders with new deps", reason: "rerender-nicht-reaktiv" },
    ]);
    expect(result.remainingTests).toBe(2);
    expect(result.remainingSource).not.toContain("rerenders with new deps");
    expect(result.remainingSource).toContain("returns the value");
    expect(result.shareHigh).toBe(false);
  });

  test("Titel mit Anführungszeichen, Halbgeviert- und Bindestrich als Trenner", () => {
    const result = leseNichtPortierbar(
      ported(
        [
          '// NICHT-PORTIERBAR: "emits "change" on update" – kein-vorbild-ereignis',
          '  // NICHT-PORTIERBAR: "returns the value" - kein-vorbild-rueckgabe',
        ],
        ["rerenders with new deps"],
      ),
      SOURCE,
    );
    expect(result.errors).toEqual([]);
    expect(result.entries.map((entry) => entry.reason)).toEqual([
      "kein-vorbild-ereignis",
      "kein-vorbild-rueckgabe",
    ]);
    expect(result.remainingTests).toBe(1);
    expect(result.shareHigh).toBe(true);
  });

  test("alle Tests gemeldet: kein Test bleibt", () => {
    const result = leseNichtPortierbar(
      [
        '// NICHT-PORTIERBAR: "returns the value" — kein-vorbild-rueckgabe',
        '// NICHT-PORTIERBAR: "emits \\"change\\" on update" — kein-vorbild-ereignis',
        '// NICHT-PORTIERBAR: "rerenders with new deps" — rerender-nicht-reaktiv',
        "",
      ].join("\n"),
      SOURCE,
    );
    expect(result.errors).toEqual([]);
    expect(result.entries).toHaveLength(3);
    expect(result.remainingTests).toBe(0);
    expect(result.shareHigh).toBe(true);
  });

  test("Fehler: unbekannter Titel, unbekannter Grund, falsches Format, doppelt, zugleich portiert", () => {
    const result = leseNichtPortierbar(
      ported(
        [
          '// NICHT-PORTIERBAR: "gibt es nicht" — kein-vorbild-store',
          '// NICHT-PORTIERBAR: "returns the value" — zu-schwierig',
          "// NICHT-PORTIERBAR: rerenders with new deps",
          '// NICHT-PORTIERBAR: "rerenders with new deps" — rerender-nicht-reaktiv',
          '// NICHT-PORTIERBAR: "rerenders with new deps" — rerender-nicht-reaktiv',
          '// NICHT-PORTIERBAR: "emits "change" on update" — kein-vorbild-ereignis',
        ],
        ["returns the value", 'emits "change" on update'],
      ),
      SOURCE,
    );
    expect(result.entries).toEqual([
      { title: "rerenders with new deps", reason: "rerender-nicht-reaktiv" },
    ]);
    expect(result.errors).toHaveLength(5);
    expect(result.errors[0]).toContain("„gibt es nicht“ ist kein Testtitel der Quelle");
    expect(result.errors[1]).toContain("Unbekannter Grund-Code „zu-schwierig“");
    expect(result.errors[2]).toContain("nicht im Format");
    expect(result.errors[3]).toContain("mehrfach");
    expect(result.errors[4]).toContain("zugleich portiert");
    expect(nichtPortierbarFehlertext(result.errors)).toContain("- Unbekannter Grund-Code");
  });

  test("Fehler: Kennwort mit formgleichen Zeichen eines anderen Alphabets", () => {
    const result = leseNichtPortierbar(
      ported(
        [
          '// NICHT-PORTIER\u0411\u0410\u0420: "returns the value" — kein-vorbild-rueckgabe',
          '// NICHT-PORTIERBAR: "rerenders with new deps" — rerender-nicht-reaktiv',
        ],
        ['emits "change" on update'],
      ),
      SOURCE,
    );
    expect(result.entries).toEqual([
      { title: "rerenders with new deps", reason: "rerender-nicht-reaktiv" },
    ]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("verschriebenem Kennwort");
    expect(result.errors[0]).toContain('"returns the value"');
  });

  test("Meldezeilen zählen nur als eigene Kommentarzeile", () => {
    const code = ported([], ["returns the value"]).replace(
      "expect(1)",
      'const s = "// NICHT-PORTIERBAR: x"; expect(1)',
    );
    expect(leseNichtPortierbar(code, SOURCE)).toMatchObject({ entries: [], errors: [] });
  });

  test("feste Liste der Grund-Codes", () => {
    expect(NICHT_PORTIERBAR_GRUENDE).toEqual([
      "kein-vorbild-ereignis",
      "kein-vorbild-rueckgabe",
      "kein-vorbild-setter",
      "kein-vorbild-attribut",
      "kein-vorbild-ereignisobjekt",
      "kein-vorbild-store",
      "kein-vorbild-slot",
      "rerender-nicht-reaktiv",
      "provider-ohne-entsprechung",
    ]);
  });
});

describe("Pflichtmeldungen", () => {
  const pflicht: Pflichtmeldung[] = [
    {
      title: 'emits "change" on update',
      reason: "kein-vorbild-ereignis",
      anlass: "Ereignis `change` ohne Vorbild",
    },
  ];
  const marker = (reason: string) =>
    `// NICHT-PORTIERBAR: "emits \\"change\\" on update" — ${reason}`;
  const rest = ["returns the value", "rerenders with new deps"];

  test("gemeldet mit dem vorgegebenen Grund: kein Fehler", () => {
    const result = leseNichtPortierbar(
      ported([marker("kein-vorbild-ereignis")], rest),
      SOURCE,
      pflicht,
    );
    expect(result.errors).toEqual([]);
    expect(result.entries).toEqual([
      { title: 'emits "change" on update', reason: "kein-vorbild-ereignis" },
    ]);
  });

  test("trotzdem portiert: Fehler mit Anlass und Meldezeile", () => {
    const result = leseNichtPortierbar(
      ported([], [...rest, 'emits "change" on update']),
      SOURCE,
      pflicht,
    );
    expect(result.errors).toEqual([
      'Test „emits "change" on update“ hat kein Vorbild der Zielschnittstelle (Ereignis `change` ' +
        "ohne Vorbild) und ist nicht zu portieren: weglassen und mit " +
        '`// NICHT-PORTIERBAR: "emits "change" on update" — kein-vorbild-ereignis` melden.',
    ]);
  });

  test("anderer Grund-Code: Fehler; mehrere Vorgaben je Titel erlauben jeden ihrer Gründe", () => {
    const wrong = leseNichtPortierbar(
      ported([marker("kein-vorbild-store")], rest),
      SOURCE,
      pflicht,
    );
    expect(wrong.errors).toEqual([
      'Test „emits "change" on update“ ist mit „kein-vorbild-store“ gemeldet; zutreffend ist ' +
        "`kein-vorbild-ereignis` (Ereignis `change` ohne Vorbild).",
    ]);
    const both = [
      ...pflicht,
      { ...pflicht[0], reason: "kein-vorbild-slot" as const, anlass: "Slot `x` ohne Vorbild" },
    ];
    expect(
      leseNichtPortierbar(ported([marker("kein-vorbild-slot")], rest), SOURCE, both).errors,
    ).toEqual([]);
  });

  test("Vorgabe mit Ausweg nennt ihn; unbekannte Titel und leere Vorgaben ändern nichts", () => {
    const withWayOut = leseNichtPortierbar(
      ported([], [...rest, 'emits "change" on update']),
      SOURCE,
      [{ ...pflicht[0], reason: "provider-ohne-entsprechung", alternative: "Provider nachziehen" }],
    );
    expect(withWayOut.errors[0]).toContain("— Provider nachziehen oder den Test weglassen und mit");
    const all = ported([], ["returns the value", 'emits "change" on update', ...rest.slice(1)]);
    expect(
      leseNichtPortierbar(all, SOURCE, [{ ...pflicht[0], title: "gibt es nicht" }]).errors,
    ).toEqual([]);
    expect(leseNichtPortierbar(all, SOURCE)).toEqual(leseNichtPortierbar(all, SOURCE, []));
  });

  test("Prompt-Block nennt Titel, Grund-Code und Anlass", () => {
    expect(pflichtmeldungBlock([])).toBe("");
    expect(pflichtmeldungBlock(pflicht)).toBe(
      "Für diese Tests gibt es kein Vorbild der Zielschnittstelle; melde sie als nicht portierbar:\n" +
        '- "emits "change" on update" — kein-vorbild-ereignis (Ereignis `change` ohne Vorbild)',
    );
  });
});
