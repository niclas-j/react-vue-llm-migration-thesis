/**
 * Ersatzantwort für `--dry-run`: eine triviale, immer grüne Kandidatendatei. Damit ist der
 * komplette Gate-Pfad (Platzierung, 5×-Läufe, Vakuität, Source-Kennzahl) ohne API-Schlüssel
 * prüfbar. Die Datei ist bewusst runnerabhängig, weil vitest keine Test-Globals bereitstellt.
 */

const VITEST = `import { describe, it, expect } from "vitest";

describe("Testsynthese-Dry-Run", () => {
  it("führt einen trivialen Kandidatentest aus", () => {
    expect(1 + 1).toBe(2);
  });

  it("führt einen zweiten trivialen Kandidatentest aus", () => {
    expect([1, 2, 3]).toHaveLength(3);
  });
});
`;

const JEST = `describe("Testsynthese-Dry-Run", () => {
  it("führt einen trivialen Kandidatentest aus", () => {
    expect(1 + 1).toBe(2);
  });

  it("führt einen zweiten trivialen Kandidatentest aus", () => {
    expect([1, 2, 3]).toHaveLength(3);
  });
});
`;

const MOCHA = `describe("Testsynthese-Dry-Run", () => {
  it("führt einen trivialen Kandidatentest aus", () => {
    if (1 + 1 !== 2) throw new Error("Arithmetik gebrochen");
  });

  it("führt einen zweiten trivialen Kandidatentest aus", () => {
    if ([1, 2, 3].length !== 3) throw new Error("Längenprüfung gebrochen");
  });
});
`;

export function fixtureCandidateCode(runner: string): string {
  if (runner === "vitest") return VITEST;
  if (runner === "mocha") return MOCHA;
  return JEST;
}
