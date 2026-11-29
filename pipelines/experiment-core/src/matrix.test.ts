import { describe, expect, it } from "vitest";
import { deterministicMatrixOrder, matrixConfigurationSha256, stableJson } from "./matrix.js";

describe("Matrix-Kern", () => {
  it("hasht Konfigurationen unabhängig von der Schlüsselreihenfolge", () => {
    expect(matrixConfigurationSha256({ a: 1, b: 2 })).toBe(
      matrixConfigurationSha256({ b: 2, a: 1 }),
    );
    expect(stableJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  });

  it("liefert für denselben Seed dieselbe Reihenfolge", () => {
    const values = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(deterministicMatrixOrder(values, "seed", (value) => value.id)).toEqual(
      deterministicMatrixOrder([...values].reverse(), "seed", (value) => value.id),
    );
  });
});
