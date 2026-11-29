import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { scopeTypecheckToSolution, workspaceRelativeDiagnosticPath } from "./typecheck-scope.js";

const WS = "/work/job/workspace";
const scope = (output: string, solutionFiles: string[], packageRoot = ".") =>
  scopeTypecheckToSolution(output, { workspace: WS, packageRoot, solutionFiles });

describe("workspaceRelativeDiagnosticPath", () => {
  it("bildet relative, ./-, Paketroot- und absolute Pfade auf den Workspace ab", () => {
    expect(workspaceRelativeDiagnosticPath("src/a.ts", WS, ".")).toBe("src/a.ts");
    expect(workspaceRelativeDiagnosticPath("./src/a.ts", WS, ".")).toBe("src/a.ts");
    expect(workspaceRelativeDiagnosticPath("src/a.ts", WS, "packages/ui")).toBe(
      "packages/ui/src/a.ts",
    );
    expect(workspaceRelativeDiagnosticPath(`${WS}/src/a.ts`, WS, "packages/ui")).toBe("src/a.ts");
    expect(workspaceRelativeDiagnosticPath("../shared/x.ts", WS, "packages/ui")).toBe(
      "packages/shared/x.ts",
    );
  });
});

describe("scopeTypecheckToSolution", () => {
  it("besteht, wenn nur Testdateien und fixe Dateien Diagnosen tragen (tsc-Format)", () => {
    const output = [
      "> typecheck",
      "> tsc --noEmit",
      "",
      "src/Button.test.tsx(12,5): error TS2345: Argument of type 'string' is not assignable.",
      "  Type 'string' is not assignable to type 'number'.",
      "src/util/format.ts(3,1): error TS7006: Parameter 'x' implicitly has an 'any' type.",
    ].join("\n");
    const result = scope(output, ["src/Button.tsx"]);
    expect(result.ok).toBe(true);
    expect(result.ignored).toEqual([
      {
        file: "src/Button.test.tsx",
        line: 12,
        column: 5,
        code: "TS2345",
        message: "Argument of type 'string' is not assignable.",
      },
      {
        file: "src/util/format.ts",
        line: 3,
        column: 1,
        code: "TS7006",
        message: "Parameter 'x' implicitly has an 'any' type.",
      },
    ]);
    expect(result.output).not.toContain("error TS");
  });

  it("scheitert an einer Diagnose in einer Lösungsdatei (vue-tsc, .vue) und zeigt nur sie", () => {
    const output = [
      "src/components/Card.vue(4,10): error TS2322: Type 'number' is not assignable to type 'string'.",
      "src/components/__tests__/Card.spec.ts(9,3): error TS2554: Expected 1 arguments, but got 0.",
      "  Folgezeile der Testdiagnose",
    ].join("\n");
    const result = scope(output, ["src/components/Card.vue"]);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("Card.vue(4,10)");
    expect(result.output).not.toContain("Card.spec.ts");
    expect(result.output).not.toContain("Folgezeile");
    expect(result.ignored.map((entry) => entry.file)).toEqual([
      "src/components/__tests__/Card.spec.ts",
    ]);
  });

  it("liest das pretty-Format mit ANSI-Farben und Codeausschnitt", () => {
    const output = [
      "\u001b[96msrc/a.test.ts\u001b[0m:\u001b[93m3\u001b[0m:\u001b[93m7\u001b[0m - \u001b[91merror\u001b[0m\u001b[90m TS2322: \u001b[0mType 'string' is not assignable to type 'number'.",
      "",
      "3 const x: number = 'a';",
      "        ~",
      "",
      "Found 1 error in src/a.test.ts\u001b[90m:3\u001b[0m",
    ].join("\n");
    const result = scope(output, ["src/a.ts"]);
    expect(result.ok).toBe(true);
    expect(result.ignored).toEqual([
      {
        file: "src/a.test.ts",
        line: 3,
        column: 7,
        code: "TS2322",
        message: "Type 'string' is not assignable to type 'number'.",
      },
    ]);
    expect(result.output).not.toContain("const x");
  });

  it("ordnet absolute Pfade und Pfade relativ zum Paketroot zu", () => {
    const absolute = scope(`${WS}/packages/ui/src/a.ts(1,1): error TS2304: Cannot find name 'x'.`, [
      "packages/ui/src/a.ts",
    ]);
    expect(absolute.ok).toBe(false);
    const relative = scope(
      "src/a.ts(1,1): error TS2304: Cannot find name 'x'.",
      ["packages/ui/src/a.ts"],
      "packages/ui",
    );
    expect(relative.ok).toBe(false);
    const fremd = scope(
      "src/b.ts(1,1): error TS2304: Cannot find name 'x'.",
      ["packages/ui/src/a.ts"],
      "packages/ui",
    );
    expect(fremd.ok).toBe(true);
    expect(fremd.ignored[0].file).toBe("packages/ui/src/b.ts");
  });

  it("ignoriert Diagnosen in node_modules als vorgegebene Dateien", () => {
    const result = scope("node_modules/lib/index.d.ts(5,3): error TS1005: ';' expected.", [
      "src/a.ts",
    ]);
    expect(result.ok).toBe(true);
    expect(result.ignored[0].file).toBe("node_modules/lib/index.d.ts");
  });

  it("wertet Diagnosen ohne Dateizuordnung weiter als Fehler", () => {
    const output = [
      "error TS5083: Cannot read file '/work/tsconfig.base.json'.",
      "src/a.test.ts(1,1): error TS2304: Cannot find name 'x'.",
    ].join("\n");
    const result = scope(output, ["src/a.ts"]);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("TS5083");
    expect(result.ignored).toHaveLength(1);
  });

  it("besteht nicht ohne jede zuordenbare Diagnose (Absturz, Fremdausgabe)", () => {
    const result = scope("Error: Cannot find module 'typescript'\n    at Module._resolve", [
      "src/a.ts",
    ]);
    expect(result.ok).toBe(false);
    expect(result.ignored).toEqual([]);
  });

  it("wertet Diagnosen in tsconfig*.json und Codes TS5xxx/TS6xxx immer", () => {
    const tsconfig = scope(
      "tsconfig.app.json(4,5): error TS1327: String literal with double quotes expected.",
      ["src/a.ts"],
    );
    expect(tsconfig.ok).toBe(false);
    expect(tsconfig.ignored).toEqual([]);
    expect(tsconfig.output).toContain("tsconfig.app.json");
    const options = scope(
      [
        "src/a.test.ts(1,1): error TS5097: An import path can only end with a '.ts' extension when 'allowImportingTsExtensions' is enabled.",
        "src/b.test.ts(2,1): error TS6133: 'x' is declared but its value is never read.",
        "src/c.test.ts(3,1): error TS2304: Cannot find name 'y'.",
      ].join("\n"),
      ["src/a.ts"],
    );
    expect(options.ok).toBe(false);
    expect(options.output).toContain("TS5097");
    expect(options.output).toContain("TS6133");
    expect(options.ignored.map((entry) => entry.code)).toEqual(["TS2304"]);
  });

  it("fileScopedTs6 (version strand): unused-code TS6xxx count only in solution files", () => {
    const output = [
      "src/unrelated.ts(2,7): error TS6133: 'x' is declared but its value is never read.",
      "src/other.test.ts(1,1): error TS6192: All imports in import declaration are unused.",
      "src/types.ts(3,1): error TS6196: 'Shape' is declared but never used.",
    ].join("\n");
    const version = scopeTypecheckToSolution(output, {
      workspace: WS,
      packageRoot: ".",
      solutionFiles: ["src/a.ts"],
      fileScopedTs6: true,
    });
    expect(version.ok).toBe(true);
    expect(version.ignored.map((entry) => entry.code)).toEqual(["TS6133", "TS6192", "TS6196"]);
    const inSolution = scopeTypecheckToSolution(
      "src/a.ts(2,7): error TS6133: 'x' is declared but its value is never read.",
      { workspace: WS, packageRoot: ".", solutionFiles: ["src/a.ts"], fileScopedTs6: true },
    );
    expect(inSolution.ok).toBe(false);
    const project = scopeTypecheckToSolution(
      [
        "src/b.ts(1,1): error TS6307: File '/w/src/c.ts' is not listed within the file list of project.",
        "src/c.test.ts(1,1): error TS5097: An import path can only end with a '.ts' extension.",
      ].join("\n"),
      { workspace: WS, packageRoot: ".", solutionFiles: ["src/a.ts"], fileScopedTs6: true },
    );
    expect(project.ok).toBe(false);
    expect(project.ignored).toEqual([]);
    // Framework strand (no option): unchanged, every TS6xxx counts.
    expect(scope(output, ["src/a.ts"]).ok).toBe(false);
    expect(scope(output, ["src/a.ts"]).ignored).toEqual([]);
  });

  it("erkennt Lösungsdateien auch über aufgelöste Symlinks", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "typecheck-scope-"));
    try {
      const real = path.join(root, "real");
      fs.mkdirSync(path.join(real, "src"), { recursive: true });
      fs.writeFileSync(path.join(real, "src", "a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(real, "src", "a.test.ts"), "\n");
      const link = path.join(root, "link");
      fs.symlinkSync(real, link);
      const realRoot = fs.realpathSync(real);
      const output = [
        `${realRoot}/src/a.ts(1,1): error TS2322: Type 'number' is not assignable to type 'string'.`,
        `${realRoot}/src/a.test.ts(1,1): error TS2304: Cannot find name 'x'.`,
      ].join("\n");
      const result = scopeTypecheckToSolution(output, {
        workspace: link,
        packageRoot: ".",
        solutionFiles: ["src/a.ts"],
      });
      expect(result.ok).toBe(false);
      expect(result.output).toContain("src/a.ts(1,1)");
      expect(result.ignored).toHaveLength(1);
      expect(result.ignored[0].code).toBe("TS2304");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("scopeTypecheckToSolution mit solutionLinked (typecheckScope=solution-linked)", () => {
  const withWorkspace = (files: Record<string, string>, run: (workspace: string) => void) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "typecheck-linked-"));
    try {
      for (const [file, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), content);
      }
      run(root);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  it("wertet einen Re-Export aus einer Lösungsdatei, den die Lösung nicht liefert", () => {
    withWorkspace(
      {
        "src/Provider/index.ts": 'export { Provider } from "./Provider.vue";\n',
        "src/Provider/Provider.vue": '<script setup lang="ts"></script>\n',
        "src/Provider/Provider.test.ts": "\n",
      },
      (workspace) => {
        const output = [
          `src/Provider/index.ts(1,10): error TS2724: '"./Provider.vue"' has no exported member named 'Provider'.`,
          "src/Provider/Provider.test.ts(1,1): error TS2345: Argument of type 'string' is not assignable.",
        ].join("\n");
        const options = {
          workspace,
          packageRoot: ".",
          solutionFiles: ["src/Provider/Provider.vue"],
        };
        const linked = scopeTypecheckToSolution(output, {
          ...options,
          solutionLinked: { aliases: [] },
        });
        expect(linked.ok).toBe(false);
        expect(linked.output).toContain("TS2724");
        expect(linked.output).not.toContain("TS2345");
        expect(linked.linked.map((d) => d.file)).toEqual(["src/Provider/index.ts"]);
        expect(linked.ignored.map((d) => d.code)).toEqual(["TS2345"]);

        const files = scopeTypecheckToSolution(output, options);
        expect(files.ok).toBe(true);
        expect(files.linked).toEqual([]);
        expect(files.ignored).toHaveLength(2);
      },
    );
  });

  it("löst Alias-Specifier auf und wertet Nutzungs-Codes an Lösungsimporten", () => {
    withWorkspace(
      {
        "src/lib/a.ts": 'import { Exact } from "@/types";\nexport type A = Exact<string>;\n',
        "src/lib/b.ts": 'import { Other } from "@/other";\nexport type B = Other<string>;\n',
      },
      (workspace) => {
        const output = [
          "src/lib/a.ts(2,17): error TS2315: Type 'Exact' is not generic.",
          "src/lib/b.ts(2,17): error TS2315: Type 'Other' is not generic.",
        ].join("\n");
        const result = scopeTypecheckToSolution(output, {
          workspace,
          packageRoot: ".",
          solutionFiles: ["src/types.ts"],
          solutionLinked: { aliases: [{ prefix: "@/", target: "src" }] },
        });
        expect(result.ok).toBe(false);
        expect(result.linked.map((d) => d.file)).toEqual(["src/lib/a.ts"]);
        expect(result.ignored.map((d) => d.file)).toEqual(["src/lib/b.ts"]);
      },
    );
  });

  it("verknüpft node_modules, Dateien außerhalb und unlesbare Dateien nie", () => {
    withWorkspace({}, (workspace) => {
      const output = [
        "node_modules/x/index.ts(1,10): error TS2724: '\"../../src/a\"' has no exported member named 'A'.",
        "../outside/x.ts(1,10): error TS2724: no exported member.",
        "src/fehlt.ts(1,10): error TS2724: no exported member.",
      ].join("\n");
      const result = scopeTypecheckToSolution(output, {
        workspace,
        packageRoot: ".",
        solutionFiles: ["src/a.ts"],
        solutionLinked: { aliases: [] },
      });
      expect(result.ok).toBe(true);
      expect(result.linked).toEqual([]);
      expect(result.ignored).toHaveLength(3);
    });
  });

  /**
   * Gespeicherte Diagnosen der schweren Sol-Läufe (edits-always-01, agent-02/04; Analyse vom
   * 07.10.2026): Dateiinhalte aus dem Bündel, Erwartung aus der Regelprüfung der Analyse. Die
   * Regel trifft useTusStore (TS2724) und VKUI Header/Input (TS2315), keinen Fall der Kategorien
   * C/D (Testaufrufe, invariante Altlasten, node_modules).
   */
  it("trifft auf den Analysedaten genau tus und VKUI Header/Input", () => {
    type Fixture = Record<
      string,
      {
        allowedFiles: string[];
        aliases: Array<{ prefix: string; target: string }>;
        files: Record<string, string>;
        diagnostics: Array<{
          file: string;
          line: number;
          column: number;
          code: string;
          message: string;
          kat: string;
          expectedLinked: boolean;
        }>;
      }
    >;
    const fixture: Fixture = JSON.parse(
      fs.readFileSync(
        path.join(import.meta.dirname, "fixtures", "solution-linked-sol61-schwer.json"),
        "utf8",
      ),
    );
    const linkedTasks = new Set<string>();
    let negatives = 0;
    for (const [taskId, task] of Object.entries(fixture)) {
      withWorkspace(task.files, (workspace) => {
        const output = task.diagnostics
          .map((d) => `${d.file}(${d.line},${d.column}): error ${d.code}: ${d.message}`)
          .join("\n");
        const result = scopeTypecheckToSolution(output, {
          workspace,
          packageRoot: ".",
          solutionFiles: task.allowedFiles,
          solutionLinked: { aliases: task.aliases },
        });
        const key = (d: { file: string; line: number; column: number; code: string }) =>
          `${d.file}:${d.line}:${d.column}:${d.code}`;
        const linked = new Set(result.linked.map(key));
        for (const diagnostic of task.diagnostics) {
          expect(linked.has(key(diagnostic)), `${taskId} ${key(diagnostic)}`).toBe(
            diagnostic.expectedLinked,
          );
          if (!diagnostic.expectedLinked) negatives += 1;
        }
        if (linked.size) linkedTasks.add(taskId);
        expect(result.ok).toBe(linked.size === 0);
      });
    }
    expect([...linkedTasks].sort()).toEqual([
      "VKCOM__VKUI__Header__react-to-vue",
      "VKCOM__VKUI__Input__react-to-vue",
      "kqito__use-tus__useTusStore__react-to-vue",
    ]);
    expect(negatives).toBeGreaterThanOrEqual(15);
  });
});

/** Real `--noEmit --pretty false` output of the compilers installed in version after trees. The
 *  non-pretty format is the same from TypeScript 3.8 to 5.x and in vue-tsc 2. */
describe("scopeTypecheckToSolution on real tsc and vue-tsc output (version strand)", () => {
  const TSC_OUTPUT = [
    "src/a.ts(2,36): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/a.ts(3,19): error TS7006: Parameter 'x' implicitly has an 'any' type.",
    "src/b.ts(1,10): error TS2305: Module '\"./a\"' has no exported member 'missing'.",
    "src/c.ts(2,1): error TS2554: Expected 2 arguments, but got 1.",
    "src/c.ts(5,14): error TS2322: Type '{ a: { b: string; }; }' is not assignable to type 'P'.",
    "  The types of 'a.b' are incompatible between these types.",
    "    Type 'string' is not assignable to type 'number'.",
  ].join("\n");

  // Identical bytes from typescript 3.8.3, 4.9.5 and 5.4.5.
  it.each(["3.8.3", "4.9.5", "5.4.5"])("reads tsc %s diagnostics and their chains", () => {
    const result = scope(TSC_OUTPUT, ["src/b.ts"]);
    expect(result.ok).toBe(false);
    expect(result.output).toBe(
      "src/b.ts(1,10): error TS2305: Module '\"./a\"' has no exported member 'missing'.",
    );
    expect(result.ignored.map((entry) => `${entry.file}:${entry.line}:${entry.code}`)).toEqual([
      "src/a.ts:2:TS2322",
      "src/a.ts:3:TS7006",
      "src/c.ts:2:TS2554",
      "src/c.ts:5:TS2322",
    ]);
    const clean = scope(TSC_OUTPUT, ["src/d.ts"]);
    expect(clean.ok).toBe(true);
    expect(clean.output).toBe("");
  });

  it("reads vue-tsc 2.0 diagnostics on .vue paths below the package root", () => {
    const output = [
      "src/Card.vue(2,17): error TS2551: Property 'toFixed' does not exist on type 'string'. Did you mean 'fixed'?",
      "src/Card.vue(6,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/use.ts(2,14): error TS2322: Type 'DefineComponent<__VLS_TypePropsToOption<{ title: string; }>, {}, unknown, {}, {}, ComponentOptionsMixin, ComponentOptionsMixin, ... 5 more ..., {}>' is not assignable to type 'number'.",
    ].join("\n");
    const result = scope(output, ["packages/ui/src/Card.vue"], "packages/ui");
    expect(result.ok).toBe(false);
    expect(result.output.split("\n")).toHaveLength(2);
    expect(result.ignored).toEqual([
      expect.objectContaining({ file: "packages/ui/src/use.ts", line: 2, code: "TS2322" }),
    ]);
  });

  it("counts project errors without a file (TS18003) and option errors in tsconfig", () => {
    const noInputs = scope(
      "error TS18003: No inputs were found in config file '/var/tmp/ts18003/tsconfig.json'. Specified 'include' paths were '[\"nothing\"]' and 'exclude' paths were '[]'.",
      ["src/a.ts"],
    );
    expect(noInputs.ok).toBe(false);
    const option = scope("tsconfig.json(1,21): error TS5023: Unknown compiler option 'bogus'.", [
      "src/a.ts",
    ]);
    expect(option.ok).toBe(false);
    expect(option.ignored).toEqual([]);
  });
});
