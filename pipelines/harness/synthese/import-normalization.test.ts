import { describe, expect, it } from "vitest";
import { normalizeRunnerImports } from "./import-normalization.js";

describe("Normalisierung der Runner-Importe", () => {
  it("ergänzt verwendete, nicht importierte Runner-Funktionen im vitest-Import", () => {
    const result = normalizeRunnerImports(
      [
        "import React from 'react';",
        "import { expect, test, vi } from 'vitest';",
        "",
        "describe('x', () => {",
        "  beforeEach(() => vi.clearAllMocks());",
        "  test('a', () => expect(1).toBe(1));",
        "});",
      ].join("\n"),
    );
    expect(result.added).toEqual(["describe", "beforeEach"]);
    expect(result.code).toContain(
      "import { expect, test, vi, describe, beforeEach } from 'vitest';",
    );
  });

  it("lässt vollständige Importe und Dateien ohne Runner-Import unverändert", () => {
    const complete = "import { describe, it, expect } from 'vitest';\ndescribe('x', () => {});\n";
    expect(normalizeRunnerImports(complete)).toEqual({ code: complete, added: [] });
    const globals = "describe('x', () => { it('a', () => expect(1).toBe(1)); });\n";
    expect(normalizeRunnerImports(globals)).toEqual({ code: globals, added: [] });
  });

  it("ergänzt `jest` nur für @jest/globals und `vi` nur für vitest", () => {
    const result = normalizeRunnerImports(
      'import { describe, it } from "@jest/globals";\ndescribe("x", () => { it("a", () => { jest.fn(); vi.fn(); expect(1).toBe(1); }); });\n',
    );
    expect(result.added).toEqual(["expect", "jest"]);
    expect(result.code).toContain('import { describe, it, expect, jest } from "@jest/globals";');
  });

  it("ignoriert lokal deklarierte oder anderswo importierte Namen, Methoden und Strings", () => {
    const code = [
      "import { expect } from 'vitest';",
      "import { test } from './helpers';",
      "const it = test;",
      "const text = 'describe(x)'; // afterEach(() => {})",
      "suite.describe('nicht frei');",
      "it('a', () => expect(text).toBeTruthy());",
    ].join("\n");
    expect(normalizeRunnerImports(code)).toEqual({ code, added: [] });
  });

  it("überspringt Typ-Importe und erhält mehrzeilige Importe", () => {
    const result = normalizeRunnerImports(
      [
        "import type { Mock } from 'vitest';",
        "import {",
        "  expect,",
        "  it,",
        "} from 'vitest';",
        "describe('x', () => { it('a', () => expect(1).toBe(1)); });",
      ].join("\n"),
    );
    expect(result.added).toEqual(["describe"]);
    expect(result.code).toContain("import {\n  expect,\n  it,\n  describe,\n} from 'vitest';");
    expect(result.code).toContain("import type { Mock } from 'vitest';");
  });
});
