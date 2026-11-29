import { describe, expect, it } from "vitest";
import { parseTypeDiagnostics, repairTypeDiagnostics } from "./type-diagnostics.js";

const FILE = "src/Thing.synth.test.tsx";

const CODE = [
  "import React from 'react';",
  "import { act, render, screen } from '@testing-library/react';",
  "import type { Props } from './Thing';",
  "",
  "const setup = (props: Props) => render(<div {...props} />);",
  "",
  "describe('Thing', () => {",
  "  it('rendert', () => {",
  "    setup({ a: 1 });",
  "    expect(screen.getByText('a')).toBeTruthy();",
  "  });",
  "",
  "  test(`kennt b`, () => {",
  "    setup({ b: 'falsch' });",
  "  });",
  "",
  "  it('bleibt', () => {",
  "    expect(1).toBe(1);",
  "  });",
  "});",
  "",
].join("\n");

const at = (line: number, column: number, code: number) => ({ line, column, code });

describe("Typdiagnosen des Runners", () => {
  it("liest Stellen der Kandidatendatei und zählt fremde Dateien getrennt", () => {
    const output = [
      "\u001b[96msrc/Thing.synth.test.tsx\u001b[0m:\u001b[93m9\u001b[0m:\u001b[93m11\u001b[0m - \u001b[91merror\u001b[0m\u001b[90m TS2345: \u001b[0mArgument of type",
      "    src/Thing.synth.test.tsx:14:13 - error TS2322: Type 'string' is not assignable",
      "    src/Thing.synth.test.tsx:14:13 - error TS2322: Type 'string' is not assignable",
      "    src/other.test.tsx:3:1 - error TS2339: Property 'x' does not exist",
    ].join("\n");
    expect(parseTypeDiagnostics(output, FILE)).toEqual({
      own: [at(9, 11, 2345), at(14, 13, 2322)],
      foreign: 1,
    });
    expect(parseTypeDiagnostics("TypeError: x is not a function", FILE).own).toEqual([]);
    const truncated =
      "nth.test.tsx:3:1 - error TS2322: x\n  src/Thing.synth.test.tsx:9:11 - error TS2345: y";
    expect(parseTypeDiagnostics(truncated, FILE)).toEqual({ own: [at(9, 11, 2345)], foreign: 0 });
    expect(parseTypeDiagnostics("other.tsx:3:1 - error TS2322: x", FILE).foreign).toBe(1);
  });

  it("entfernt nur die Tests, in denen eine Diagnose liegt", () => {
    const repair = repairTypeDiagnostics(CODE, FILE, {
      own: [at(9, 11, 2345), at(14, 13, 2322)],
      foreign: 0,
    });
    expect(repair?.removedTitles).toEqual(["rendert", "kennt b"]);
    expect(repair?.codes).toEqual(["TS2322", "TS2345"]);
    expect(repair?.code).toContain("it('bleibt'");
    expect(repair?.code).not.toContain("rendert");
    expect(repair?.code).not.toContain("kennt b");
  });

  it("entfernt unbenutzte Importnamen und leere Importdeklarationen", () => {
    const single = repairTypeDiagnostics(CODE, FILE, { own: [at(2, 10, 6133)], foreign: 0 });
    expect(single?.removedImports).toEqual(["act"]);
    expect(single?.removedTitles).toEqual([]);
    expect(single?.code).toContain("import { render, screen } from '@testing-library/react';");
    expect(single?.code).toContain("import React from 'react';");

    const whole = repairTypeDiagnostics(CODE, FILE, {
      own: [at(1, 8, 6133), at(3, 1, 6133)],
      foreign: 0,
    });
    expect(whole?.code.startsWith("import { act, render, screen }")).toBe(true);
    expect(whole?.code).not.toContain("./Thing'");

    const mixed = repairTypeDiagnostics(
      "import React, { useState, useRef as ref } from 'react';\nit('a', () => { ref; });\n",
      FILE,
      { own: [at(1, 8, 6133), at(1, 17, 6133)], foreign: 0 },
    );
    expect(mixed?.code.split("\n")[0]).toBe("import { useRef as ref } from 'react';");
  });

  it("lässt den Kandidaten unverändert, wenn eine Diagnose nicht eindeutig zuordenbar ist", () => {
    const outsideTest = { own: [at(5, 15, 2322), at(9, 11, 2345)], foreign: 0 };
    expect(repairTypeDiagnostics(CODE, FILE, outsideTest)).toBeNull();
    const foreign = { own: [at(9, 11, 2345)], foreign: 1 };
    expect(repairTypeDiagnostics(CODE, FILE, foreign)).toBeNull();
    expect(repairTypeDiagnostics(CODE, FILE, { own: [], foreign: 0 })).toBeNull();
    expect(repairTypeDiagnostics(CODE, FILE, { own: [at(99, 1, 2322)], foreign: 0 })).toBeNull();
    const dynamic = "const n = 1;\nit(`fall ${n}`, () => {\n  const x: number = 'a';\n});\n";
    expect(repairTypeDiagnostics(dynamic, FILE, { own: [at(3, 9, 2322)], foreign: 0 })).toBeNull();
    const each = "it.each([1])('fall %s', (n) => {\n  const x: string = n;\n});\n";
    expect(repairTypeDiagnostics(each, FILE, { own: [at(2, 9, 2322)], foreign: 0 })).toBeNull();
    const unusedHelper = "const helper = 1;\nit('a', () => {});\n";
    expect(
      repairTypeDiagnostics(unusedHelper, FILE, { own: [at(1, 7, 6133)], foreign: 0 }),
    ).toBeNull();
  });
});
