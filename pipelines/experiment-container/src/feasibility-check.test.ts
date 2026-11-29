import { describe, expect, it } from "vitest";
import {
  assessDiagnostics,
  classifyCause,
  parseRuntimeProbeReport,
  parseTypecheckOutput,
  probeFileFor,
  runtimeProbeSource,
  runtimeProbeTargets,
  summarizeTask,
} from "./feasibility-check.js";

const OUTPUT = [
  "> artifact-target@0.0.0 typecheck",
  "src/Matcher.ts(4,39): error TS7016: Could not find a declaration file for module './pathToRegexp'.",
  "src/Matcher.ts(7,8): error TS2305: Module '\"./typeUtils\"' has no exported member 'Query'.",
  "src/resolver.ts(19,23): error TS2503: Cannot find namespace 'React'.",
  "src/ResolverUtils.ts(131,7): error TS2304: Cannot find name '__DEV__'.",
  "src/constants/index.ts(5,15): error TS2307: Cannot find module './chat' or its corresponding type declarations.",
  "src/api.ts(2,20): error TS2307: Cannot find module 'types/errors' or its corresponding type declarations.",
  "src/api.ts(3,20): error TS2307: Cannot find module 'reactstrap' or its corresponding type declarations.",
  "src/Link.vue(1,1): error TS2307: Cannot find module 'missing-lib' or its corresponding type declarations.",
].join("\n");

describe("parseTypecheckOutput", () => {
  it("liest tsc- und vue-tsc-Zeilen und ignoriert npm-Kopfzeilen", () => {
    const diagnostics = parseTypecheckOutput(OUTPUT);
    expect(diagnostics).toHaveLength(8);
    expect(diagnostics[0]).toEqual({
      file: "src/Matcher.ts",
      line: 4,
      column: 39,
      code: "TS7016",
      message: "Could not find a declaration file for module './pathToRegexp'.",
    });
  });
});

describe("classifyCause", () => {
  const hasSrcTypes = (relative: string) => relative === "src/types";
  it("trennt Quell-Framework, Closure-Lücke, baseUrl-Import und fehlendes Paket", () => {
    expect(classifyCause("TS2503", "Cannot find namespace 'React'.", hasSrcTypes)).toBe(
      "quell-framework",
    );
    expect(classifyCause("TS2307", "Cannot find module 'vue'", hasSrcTypes)).toBe(
      "quell-framework",
    );
    expect(classifyCause("TS2307", "Cannot find module './chat'", hasSrcTypes)).toBe(
      "closure-luecke",
    );
    expect(classifyCause("TS2307", "Cannot find module 'types/errors'", hasSrcTypes)).toBe(
      "baseurl-import",
    );
    expect(classifyCause("TS2307", "Cannot find module 'reactstrap'", hasSrcTypes)).toBe(
      "paket-fehlt",
    );
    expect(classifyCause("TS2304", "Cannot find name '__DEV__'.", hasSrcTypes)).toBe(
      "ambient-global",
    );
    expect(classifyCause("TS7016", "Could not find a declaration file", hasSrcTypes)).toBe(
      "js-ohne-typen",
    );
  });
});

describe("assessDiagnostics und summarizeTask", () => {
  it("blockiert nur harte Fehler in nicht editierbaren Dateien", () => {
    const diagnostics = assessDiagnostics(
      parseTypecheckOutput(OUTPUT),
      ["src/Link.vue", "src/typeUtils.ts"],
      (relative) => relative === "src/types",
    );
    const summary = summarizeTask("t", "k", 2, diagnostics);
    expect(summary.status).toBe("blockiert");
    expect(summary.causes).toEqual([
      "ambient-global",
      "baseurl-import",
      "closure-luecke",
      "js-ohne-typen",
      "paket-fehlt",
      "quell-framework",
    ]);
    expect(summary.blockingFiles).not.toContain("src/Link.vue");
    expect(diagnostics.find((d) => d.code === "TS2305")?.blocking).toBe(false);
  });

  it("meldet reine Stub-Folgefehler als stub-fehler", () => {
    const diagnostics = assessDiagnostics(
      parseTypecheckOutput(
        "src/Matcher.ts(7,8): error TS2305: Module '\"./typeUtils\"' has no exported member 'Query'.",
      ),
      [],
      () => false,
    );
    expect(summarizeTask("t", "k", 2, diagnostics).status).toBe("stub-fehler");
    expect(summarizeTask("t", "k", 0, []).status).toBe("ok");
  });
});

describe("Laufzeitprobe", () => {
  it("importiert nur nicht editierbare Quellmodule unter src", () => {
    const targets = runtimeProbeTargets(
      [
        "src/a.ts",
        "src/b.vue",
        "src/entry.tsx",
        "src/env.d.ts",
        "src/a.test.ts",
        "src/__tests__/x.ts",
        "src/style.css",
        "tests/setup.ts",
        "vite.config.ts",
      ],
      ["src/entry.tsx"],
      [],
    );
    expect(targets).toEqual(["src/a.ts", "src/b.vue"]);
    const source = runtimeProbeSource("src/__tests__/a.test.ts", "// original\n", targets);
    expect(source.startsWith("// original\n")).toBe(true);
    expect(source).toContain('["src/a.ts","../a.ts"]');
    expect(probeFileFor("src/__tests__/a.test.tsx")).toBe("src/__tests__/a.maprobe.test.tsx");
    expect(probeFileFor("src/__tests__/b.ts")).toBe("src/__tests__/b.maprobe.test.ts");
  });

  it("liest fehlgeschlagene Importe aus dem Vitest-Bericht", () => {
    const failures = parseRuntimeProbeReport({
      testResults: [
        {
          name: "/w/src/a.maprobe.test.ts",
          status: "failed",
          assertionResults: [
            { title: "renders", status: "failed", failureMessages: ["stub"] },
            { title: "ma-probe:src/a.ts", status: "passed", failureMessages: [] },
            {
              title: "ma-probe:src/util/date.ts",
              status: "failed",
              failureMessages: ['Failed to resolve import "dayjs"'],
            },
          ],
        },
      ],
    });
    expect(failures).toEqual([
      {
        file: "src/util/date.ts",
        testFile: "/w/src/a.maprobe.test.ts",
        message: 'Failed to resolve import "dayjs"',
      },
    ]);
  });
});
