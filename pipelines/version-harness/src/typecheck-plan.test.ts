import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  closureLanguage,
  directoryTreeReader,
  effectiveTsconfig,
  installedTypescriptVersion,
  isTypeScriptVue,
  noEmitConfigOverrides,
  resolvedCompilerOptions,
  nearestTsconfig,
  resolveCheckerBinary,
  resolveCheckerScript,
  tsconfigCovers,
  typecheckPlan,
  type TreeReader,
} from "./typecheck-plan.js";

const tree = (files: Record<string, string>): TreeReader => ({
  read: (rel) => files[rel] ?? null,
});

const VUE_TS = '<template><div /></template>\n<script setup lang="ts">\nconst a = 1;\n</script>\n';
const VUE_JS = "<template><div /></template>\n<script>\nexport default {};\n</script>\n";

describe("closureLanguage", () => {
  it("classifies script extensions and .vue script blocks", () => {
    expect(isTypeScriptVue(VUE_TS)).toBe(true);
    expect(isTypeScriptVue("<script lang='tsx'>\n</script>")).toBe(true);
    expect(isTypeScriptVue('<script>\n</script>\n<script setup lang="ts">\n</script>')).toBe(true);
    expect(isTypeScriptVue(VUE_JS)).toBe(false);
    const reader = tree({ "src/A.vue": VUE_TS, "src/B.vue": VUE_JS });
    expect(closureLanguage(["src/a.ts", "src/b.mts"], reader).languageClass).toBe("ts");
    expect(closureLanguage(["src/a.jsx", "src/b.cjs"], reader).languageClass).toBe("js");
    expect(closureLanguage(["src/a.ts", "src/b.js"], reader).languageClass).toBe("mixed");
    expect(closureLanguage(["src/A.vue"], reader)).toEqual({
      languageClass: "ts",
      hasTsScript: false,
      hasTsVue: true,
    });
    expect(closureLanguage(["src/B.vue", "src/x.css"], reader).languageClass).toBe("js");
    expect(closureLanguage(["src/A.vue", "src/B.vue"], reader).languageClass).toBe("mixed");
  });
});

describe("typecheckPlan", () => {
  const base = {
    "package.json": '{"devDependencies":{"typescript":"^4.9.0"}}',
    "tsconfig.json": "{}",
  };

  it("finds the nearest tsconfig from the entry directory up to the workspace root", () => {
    const reader = tree({ "tsconfig.json": "{}", "packages/ui/tsconfig.json": "{}" });
    expect(nearestTsconfig("packages/ui/src/deep/a.ts", reader)).toBe("packages/ui/tsconfig.json");
    expect(nearestTsconfig("packages/core/src/a.ts", reader)).toBe("tsconfig.json");
    expect(nearestTsconfig("a.ts", reader)).toBe("tsconfig.json");
    expect(nearestTsconfig("src/a.ts", tree({}))).toBeNull();
  });

  it("plans tsc with the tsconfig relative to the package root", () => {
    const result = typecheckPlan({
      files: ["packages/ui/src/a.ts"],
      entryFile: "packages/ui/src/a.ts",
      packageRoot: "packages/ui",
      reader: tree({
        ...base,
        "packages/ui/package.json": "{}",
        "packages/ui/tsconfig.json": "{}",
      }),
    });
    expect(result).toEqual({
      languageClass: "ts",
      plan: {
        checker: "tsc",
        tsconfig: "packages/ui/tsconfig.json",
        command: ["tsc", "--noEmit", "-p", "tsconfig.json", "--pretty", "false"],
      },
    });
    const rootConfig = typecheckPlan({
      files: ["packages/ui/src/a.ts"],
      entryFile: "packages/ui/src/a.ts",
      packageRoot: "packages/ui",
      reader: tree(base),
    });
    expect(rootConfig.plan?.command).toEqual([
      "tsc",
      "--noEmit",
      "-p",
      "../../tsconfig.json",
      "--pretty",
      "false",
    ]);
  });

  it("prefers vue-tsc for a TS .vue file when it is declared", () => {
    const reader = tree({
      ...base,
      "package.json": '{"devDependencies":{"typescript":"^5.0.0","vue-tsc":"^2.0.0"}}',
      "src/A.vue": VUE_TS,
    });
    const result = typecheckPlan({
      files: ["src/A.vue", "src/use.ts"],
      entryFile: "src/A.vue",
      packageRoot: ".",
      reader,
    });
    expect(result.plan?.checker).toBe("vue-tsc");
    expect(result.plan?.command[0]).toBe("vue-tsc");
    expect(result.plan?.tsconfig).toBe("tsconfig.json");
  });

  it("falls back to tsc for TS scripts and needs vue-tsc when TS lives only in .vue files", () => {
    const reader = tree({ ...base, "src/A.vue": VUE_TS });
    expect(
      typecheckPlan({
        files: ["src/A.vue", "src/use.ts"],
        entryFile: "src/A.vue",
        packageRoot: ".",
        reader,
      }).plan?.checker,
    ).toBe("tsc");
    expect(
      typecheckPlan({ files: ["src/A.vue"], entryFile: "src/A.vue", packageRoot: ".", reader }),
    ).toEqual({ languageClass: "ts", plan: null, skipped: "no-checker" });
  });

  it("names the skip reason without a plan", () => {
    expect(
      typecheckPlan({
        files: ["src/a.js"],
        entryFile: "src/a.js",
        packageRoot: ".",
        reader: tree(base),
      }),
    ).toEqual({ languageClass: "js", plan: null, skipped: "js" });
    expect(
      typecheckPlan({
        files: ["src/a.ts", "src/b.js"],
        entryFile: "src/a.ts",
        packageRoot: ".",
        reader: tree({ "package.json": base["package.json"] }),
      }),
    ).toEqual({ languageClass: "mixed", plan: null, skipped: "no-tsconfig" });
    expect(
      typecheckPlan({
        files: ["src/a.ts"],
        entryFile: "src/a.ts",
        packageRoot: ".",
        reader: tree({ "package.json": '{"dependencies":{"vue":"3"}}', "tsconfig.json": "{}" }),
      }),
    ).toEqual({ languageClass: "ts", plan: null, skipped: "no-checker" });
  });

  it("accepts a checker declared in the workspace root of a package", () => {
    const result = typecheckPlan({
      files: ["packages/ui/src/a.ts"],
      entryFile: "packages/ui/src/a.ts",
      packageRoot: "packages/ui",
      reader: tree({ ...base, "packages/ui/package.json": '{"dependencies":{"vue":"3"}}' }),
    });
    expect(result.plan?.checker).toBe("tsc");
  });
});

describe("solution-style tsconfig", () => {
  const vueApp = {
    "package.json": '{"devDependencies":{"vue-tsc":"^2.0.0","typescript":"~5.4.0"}}',
    "tsconfig.json": [
      "{",
      '  "files": [],',
      "  // create-vue layout",
      '  "references": [',
      '    { "path": "./tsconfig.node.json" },',
      '    { "path": "./tsconfig.app.json" },',
      '    { "path": "./tsconfig.vitest.json" },',
      "  ]",
      "}",
    ].join("\n"),
    "tsconfig.node.json":
      '{"extends":"@tsconfig/node20/tsconfig.json","include":["vite.config.*"]}',
    "tsconfig.app.json":
      '{"extends":"@vue/tsconfig/tsconfig.dom.json","include":["env.d.ts","src/**/*","src/**/*.vue"],"exclude":["src/**/__tests__/*"]}',
    "tsconfig.vitest.json": '{"extends":"./tsconfig.app.json","exclude":[]}',
    "src/components/A.vue": VUE_TS,
  };

  it("plans the first referenced config whose include covers the entry", () => {
    const reader = tree(vueApp);
    expect(effectiveTsconfig("src/components/A.vue", reader)).toEqual({
      tsconfig: "tsconfig.app.json",
    });
    const result = typecheckPlan({
      files: ["src/components/A.vue"],
      entryFile: "src/components/A.vue",
      packageRoot: ".",
      reader,
    });
    expect(result.plan).toEqual({
      checker: "vue-tsc",
      tsconfig: "tsconfig.app.json",
      command: ["vue-tsc", "--noEmit", "-p", "tsconfig.app.json", "--pretty", "false"],
    });
    // Excluded from the app config; the vitest config inherits its include and clears exclude.
    expect(effectiveTsconfig("src/components/__tests__/A.spec.ts", reader)).toEqual({
      tsconfig: "tsconfig.vitest.json",
    });
  });

  it("follows relative extends for include and resolves references in a sub-package", () => {
    const reader = tree({
      "apps/web/tsconfig.json":
        '{"extends":"../../tsconfig.base.json","files":[],"include":[],"references":[{"path":"./tsconfig.app.json"},{"path":"./tsconfig.spec.json"}]}',
      "apps/web/tsconfig.app.json":
        '{"extends":"./tsconfig.json","files":["../../node_modules/@nrwl/react/typings/image.d.ts"],"exclude":["**/*.spec.tsx"],"include":["**/*.ts","**/*.tsx"]}',
      "apps/web/tsconfig.spec.json": '{"extends":"./tsconfig.json","include":["**/*.spec.tsx"]}',
      "apps/web/tsconfig.lib.json": '{"extends":"./tsconfig.app.json"}',
    });
    expect(effectiveTsconfig("apps/web/src/app/breadcrumb.tsx", reader)).toEqual({
      tsconfig: "apps/web/tsconfig.app.json",
    });
    expect(effectiveTsconfig("apps/web/src/app/breadcrumb.spec.tsx", reader)).toEqual({
      tsconfig: "apps/web/tsconfig.spec.json",
    });
    expect(tsconfigCovers("apps/web/tsconfig.lib.json", "apps/web/src/x.ts", reader)).toBe(true);
    expect(
      tsconfigCovers(
        "apps/web/tsconfig.app.json",
        "node_modules/@nrwl/react/typings/image.d.ts",
        reader,
      ),
    ).toBe(true);
  });

  it("skips with no-covering-tsconfig when no reference covers the entry", () => {
    const reader = tree({
      ...vueApp,
      "tsconfig.app.json": '{"include":["src/app/**/*"]}',
      "tsconfig.vitest.json": '{"include":["tests/**/*"]}',
    });
    expect(
      typecheckPlan({
        files: ["src/components/A.vue"],
        entryFile: "src/components/A.vue",
        packageRoot: ".",
        reader,
      }),
    ).toEqual({ languageClass: "ts", plan: null, skipped: "no-covering-tsconfig" });
  });

  it("keeps an ordinary config and treats an include without extension as a directory", () => {
    const reader = tree({ "tsconfig.json": '{"include":["src"],"references":[{"path":"./x"}]}' });
    expect(effectiveTsconfig("src/a.ts", reader)).toEqual({ tsconfig: "tsconfig.json" });
    expect(tsconfigCovers("tsconfig.json", "src/deep/a.ts", reader)).toBe(true);
    expect(tsconfigCovers("tsconfig.json", "lib/a.ts", reader)).toBe(false);
  });

  it("the planned config of the review fixture checks what the solution config skips (real tsc)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "solution-tsconfig-"));
    try {
      fs.mkdirSync(path.join(root, "src"));
      fs.writeFileSync(
        path.join(root, "tsconfig.json"),
        '{"files":[],"references":[{"path":"./tsconfig.app.json"}]}',
      );
      fs.writeFileSync(
        path.join(root, "tsconfig.app.json"),
        '{"compilerOptions":{"composite":true,"strict":true},"include":["src"]}',
      );
      fs.writeFileSync(path.join(root, "src", "a.ts"), 'const x: number = "a"; export {x}\n');
      fs.writeFileSync(
        path.join(root, "package.json"),
        '{"devDependencies":{"typescript":"^5.0.0"}}',
      );
      const plan = typecheckPlan({
        files: ["src/a.ts"],
        entryFile: "src/a.ts",
        packageRoot: ".",
        reader: directoryTreeReader(root),
      }).plan!;
      expect(plan.tsconfig).toBe("tsconfig.app.json");
      const tsc = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "..",
        "node_modules",
        "typescript",
        "bin",
        "tsc",
      );
      const run = (args: string[]) =>
        spawnSync(process.execPath, [tsc, ...args], { cwd: root, encoding: "utf8" });
      expect(run(["--noEmit", "-p", "tsconfig.json", "--pretty", "false"]).status).toBe(0);
      const planned = run(plan.command.slice(1));
      expect(planned.status).not.toBe(0);
      expect(planned.stdout).toMatch(/src\/a\.ts\(1,7\): error TS2322/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("resolveCheckerScript", () => {
  it("uses a node .bin target directly and the package bin behind a shell shim", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "checker-script-"));
    try {
      const pkg = path.join(root, "node_modules", "typescript");
      fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
      fs.writeFileSync(
        path.join(pkg, "bin", "tsc"),
        "#!/usr/bin/env node\nrequire('../lib/tsc.js')\n",
      );
      fs.writeFileSync(path.join(pkg, "package.json"), '{"bin":{"tsc":"./bin/tsc"}}');
      fs.mkdirSync(path.join(root, "node_modules", ".bin"));
      const link = path.join(root, "node_modules", ".bin", "tsc");
      fs.symlinkSync("../typescript/bin/tsc", link);
      expect(resolveCheckerScript(root, ".", "tsc", link)).toBe(
        fs.realpathSync(path.join(pkg, "bin", "tsc")),
      );
      fs.rmSync(link);
      fs.writeFileSync(link, '#!/bin/sh\nexec node "../typescript/bin/tsc" "$@"\n');
      expect(resolveCheckerScript(root, ".", "tsc", link)).toBe(path.join(pkg, "bin", "tsc"));
      expect(resolveCheckerScript(root, ".", "unknown", link)).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("resolveCheckerBinary", () => {
  it("walks from the package root up to the workspace root", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "checker-binary-"));
    try {
      fs.mkdirSync(path.join(root, "node_modules", ".bin"), { recursive: true });
      fs.writeFileSync(path.join(root, "node_modules", ".bin", "tsc"), "");
      fs.mkdirSync(path.join(root, "packages", "ui", "node_modules", ".bin"), { recursive: true });
      fs.writeFileSync(path.join(root, "packages", "ui", "node_modules", ".bin", "vue-tsc"), "");
      expect(resolveCheckerBinary(root, "packages/ui", "vue-tsc")).toBe(
        path.join(root, "packages", "ui", "node_modules", ".bin", "vue-tsc"),
      );
      expect(resolveCheckerBinary(root, "packages/ui", "tsc")).toBe(
        path.join(root, "node_modules", ".bin", "tsc"),
      );
      expect(resolveCheckerBinary(root, ".", "vue-tsc")).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("noEmit overrides for composite configs", () => {
  function workspace(files: Record<string, string>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "composite-config-"));
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    return root;
  }
  const args = ["--noEmit", "-p", "tsconfig.json", "--pretty", "false"];

  it("resolves compilerOptions through relative and package extends, later entries winning", () => {
    const reader = tree({
      "app/tsconfig.json": JSON.stringify({
        extends: ["@scope/base/tsconfig", "./local"],
        compilerOptions: { strict: true },
      }),
      "app/local.json": '{"compilerOptions":{"incremental":true}}',
      "node_modules/@scope/base/tsconfig.json":
        '{"compilerOptions":{"composite":true,"incremental":false}}',
    });
    expect(resolvedCompilerOptions("app/tsconfig.json", reader)).toEqual({
      composite: true,
      incremental: true,
      strict: true,
    });
  });

  it("appends the overrides for TypeScript 3.8 and 3.9 only", () => {
    const root = workspace({
      "pkg/tsconfig.json": '{"extends":"./base.json","include":["src"]}',
      "pkg/base.json":
        '{"compilerOptions":{"composite":true,"incremental":true,"tsBuildInfoFile":"./b"}}',
      "node_modules/typescript/package.json": '{"version":"3.8.3"}',
    });
    try {
      expect(installedTypescriptVersion(root, "pkg")).toBe("3.8.3");
      const overrides = (typescriptVersion: string | null, given = args) =>
        noEmitConfigOverrides({
          workspace: root,
          packageRoot: "pkg",
          args: given,
          typescriptVersion,
        });
      expect(overrides("3.8.3")).toEqual([
        "--composite",
        "false",
        "--incremental",
        "false",
        "--tsBuildInfoFile",
        "null",
      ]);
      expect(overrides("3.9.10")).toHaveLength(6);
      for (const version of ["3.7.5", "4.0.8", "5.6.3", null])
        expect(overrides(version)).toEqual([]);
      expect(overrides("3.8.3", [...args, "--composite", "false"])).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("turns off emitDeclarationOnly for every TypeScript version", () => {
    const root = workspace({
      "tsconfig.json": '{"extends":"./base.json"}',
      "base.json": '{"compilerOptions":{"declaration":true,"emitDeclarationOnly":true}}',
    });
    try {
      const overrides = (typescriptVersion: string | null, given = args) =>
        noEmitConfigOverrides({
          workspace: root,
          packageRoot: ".",
          args: given,
          typescriptVersion,
        });
      for (const version of ["3.8.3", "4.7.4", "5.5.4", null])
        expect(overrides(version)).toEqual(["--emitDeclarationOnly", "false"]);
      expect(overrides("4.7.4", [...args, "--emitDeclarationOnly", "false"])).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves a config without composite or incremental unchanged", () => {
    const root = workspace({ "tsconfig.json": '{"compilerOptions":{"strict":true}}' });
    try {
      expect(
        noEmitConfigOverrides({
          workspace: root,
          packageRoot: ".",
          args,
          typescriptVersion: "3.8.3",
        }),
      ).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
