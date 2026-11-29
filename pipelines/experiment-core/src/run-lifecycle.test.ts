import { describe, expect, it } from "vitest";
import { finalizedRunDisposition, runTerminal } from "./run-lifecycle.js";

describe("Run-Lifecycle", () => {
  it("markiert fachlich ausgewertete Fehlschläge als vollständig", () => {
    const result = {
      terminal: runTerminal({ outcome: "fail", reason: "assertion-fail" }),
    };
    expect(finalizedRunDisposition(result)).toBe("complete");
  });

  it("hält Infrastrukturabbrüche wiederaufnehmbar", () => {
    const result = {
      terminal: runTerminal({
        resume: "retryable",
        outcome: "not-evaluable",
        reason: "filesystem-write-error",
      }),
    };
    expect(finalizedRunDisposition(result)).toBe("retryable");
  });

  it("akzeptiert keine bloß vorhandene Ergebnisdatei", () => {
    expect(finalizedRunDisposition({ triage: "gruen" })).toBeNull();
  });
});
