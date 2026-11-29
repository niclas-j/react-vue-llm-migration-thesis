import { describe, expect, it } from "vitest";
import {
  classifyTestProcessFailure,
  isInfrastructureTestFailure,
  testExecutionTelemetry,
} from "./test-execution.js";

describe("Testprozess-Klassifikation", () => {
  it("erkennt eine leere Testselektion getrennt vom Runnerfehler", () => {
    expect(
      classifyTestProcessFailure({
        reportPresent: false,
        reportParsed: false,
        stderr: "No test files found",
      }),
    ).toBe("test-selection-empty");
  });

  it("erkennt einen fehlgeschlagenen npm-Pretest als deterministische Testvorbedingung", () => {
    const kind = classifyTestProcessFailure({
      reportPresent: false,
      reportParsed: false,
      stderr:
        "> threat-dragon@2.6.0 pretest\n> npm run lint\n\nLocaleSelect.vue\n  10:28 error '.native' is deprecated\n",
    });
    expect(kind).toBe("pretest-failed");
    expect(isInfrastructureTestFailure(kind)).toBe(false);
  });

  it("delegiert Infrastrukturfehler an die gemeinsame Taxonomie", () => {
    const kind = classifyTestProcessFailure({
      spawnErrorCode: "ETIMEDOUT",
      reportPresent: false,
      reportParsed: false,
    });
    expect(kind).toBe("test-timeout");
    expect(isInfrastructureTestFailure(kind)).toBe(true);
  });

  it("normalisiert Spawn-Telemetrie", () => {
    const telemetry = testExecutionTelemetry({
      runner: "vitest",
      command: "npx",
      args: ["vitest", "run"],
      cwd: "/work",
      durationMs: 42,
      reportPresent: true,
      reportParsed: true,
      result: {
        pid: 1,
        output: [null, "", ""],
        stdout: "",
        stderr: "",
        status: 0,
        signal: null,
        error: undefined,
      },
    });
    expect(telemetry).toMatchObject({
      runner: "vitest",
      scriptName: null,
      status: 0,
      timedOut: false,
      durationMs: 42,
    });
  });
});
