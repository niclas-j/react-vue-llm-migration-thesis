import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONCURRENCY_OVERRIDE_ENV,
  DATASET_BUNDLE_SHA256_LABEL,
  DATASET_IMAGE_LABEL,
  EXPERIMENT_CONFIG_SHA256_LABEL,
  RUN_EXPERIMENT_COMMAND,
  resolveConcurrencyOverride,
} from "./container-contract.js";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");

function dockerfile(name: string): string {
  return readFileSync(path.join(PACKAGE_ROOT, name), "utf8");
}

/** `CMD ["…", …]` in JSON-Form; die Shell-Form waere ein anderer Vertrag und faellt hier durch. */
function cmd(text: string): string[] {
  const line = text.split("\n").findLast((entry) => entry.startsWith("CMD ["));
  if (!line) throw new Error("Dockerfile ohne CMD in JSON-Form");
  return JSON.parse(line.slice("CMD ".length)) as string[];
}

/** Zeilen der Stufe `name` bis zur naechsten FROM-Zeile. */
function stage(text: string, name: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^FROM .* AS ${name}$`).test(line));
  if (start < 0) throw new Error(`Stufe fehlt: ${name}`);
  const end = lines.findIndex((line, index) => index > start && line.startsWith("FROM "));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

describe("Container-Vertrag", () => {
  it("startet Datensatz- und Experiment-Image mit RUN_EXPERIMENT_COMMAND", () => {
    expect(cmd(stage(dockerfile("Dockerfile"), "dataset"))).toEqual([...RUN_EXPERIMENT_COMMAND]);
    expect(cmd(dockerfile("Dockerfile.experiment"))).toEqual([...RUN_EXPERIMENT_COMMAND]);
  });

  it("setzt die Label-Schluessel, die der Host wieder ausliest", () => {
    expect(dockerfile("Dockerfile.dataset")).toContain(DATASET_BUNDLE_SHA256_LABEL);
    expect(dockerfile("Dockerfile.experiment")).toContain(EXPERIMENT_CONFIG_SHA256_LABEL);
    expect(dockerfile("Dockerfile.experiment")).toContain(DATASET_IMAGE_LABEL);
  });

  it("legt den Harness ueber den Datensatz-Unterbau, nicht darunter", () => {
    const dataset = dockerfile("Dockerfile.dataset");
    expect(dataset).not.toMatch(/HARNESS_IMAGE|pipelines\//);
    expect(dataset).toMatch(/^FROM \$\{RUNTIME_IMAGE\}$/m);
    const harness = dockerfile("Dockerfile");
    expect(harness).toMatch(/^FROM \$\{BASE_IMAGE\} AS harness$/m);
    expect(stage(harness, "dataset")).toMatch(/^FROM harness AS dataset$/m);
    expect(dockerfile("Dockerfile.runtime")).not.toMatch(/^(COPY|ADD) /m);
  });
});

describe("Laufzeit-Override der concurrency", () => {
  it("fehlt ohne Flag und ohne bzw. mit leerer Variable", () => {
    expect(resolveConcurrencyOverride({})).toBeUndefined();
    expect(resolveConcurrencyOverride({ [CONCURRENCY_OVERRIDE_ENV]: "" })).toBeUndefined();
  });

  it("liest die Variable und laesst das Flag Vorrang haben", () => {
    expect(resolveConcurrencyOverride({ [CONCURRENCY_OVERRIDE_ENV]: "12" })).toEqual({
      value: 12,
      source: "env",
    });
    expect(resolveConcurrencyOverride({ [CONCURRENCY_OVERRIDE_ENV]: "12" }, "48")).toEqual({
      value: 48,
      source: "flag",
    });
  });

  it.each(["0", "-3", "1.5", "zwoelf", "1e3", " ", "99999999999999999999"])(
    "lehnt %j ab",
    (wert) => {
      expect(() => resolveConcurrencyOverride({ [CONCURRENCY_OVERRIDE_ENV]: wert }, wert)).toThrow(
        /positive Ganzzahl/,
      );
    },
  );
});
