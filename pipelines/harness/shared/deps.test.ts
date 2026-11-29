import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  depKey,
  ensureFrameworkCounterpartDeps,
  ensureJestDomSetup,
  ensureScaffoldToolingPeers,
  frameworkInstallEnv,
  missingDirectDeps,
  needsJestDomSetup,
  FRAMEWORK_DEP_CACHE_SCHEMA,
  FRAMEWORK_NPM_INSTALL_FLAGS,
  isNodeBuiltin,
  resolveDepRange,
  sanitizeScaffoldPackage,
  scaffoldDepPlan,
  setupNodeModules,
  sourceFrameworkNamed,
} from "./deps.js";
import type { BundleContext } from "./bundle.js";
import { Logger } from "./io.js";

function scaffold(root: string, lockVersion: string): string {
  const target = path.join(root, lockVersion);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(
    path.join(target, "package.json"),
    `${JSON.stringify({ dependencies: { react: "^18.3.1" } })}\n`,
  );
  fs.writeFileSync(
    path.join(target, "package-lock.json"),
    `${JSON.stringify({ lockfileVersion: 3, marker: lockVersion })}\n`,
  );
  return target;
}

test("Cache-Schlüssel bindet auch den exakten Lockfile-Inhalt", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deps-key-"));
  try {
    assert.notEqual(depKey(scaffold(root, "a")), depKey(scaffold(root, "b")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Installationsprofil toleriert irrelevante Peer-Konflikte extrahierter Fremdpakete", () => {
  assert.deepEqual(FRAMEWORK_NPM_INSTALL_FLAGS, ["--no-audit", "--no-fund", "--legacy-peer-deps"]);
  assert.equal(FRAMEWORK_DEP_CACHE_SCHEMA, "framework-deps-v3");
});

test("bindet den bei Legacy-Peer-Auflösung nötigen Testing-Library-Peer explizit", () => {
  const pkg: { devDependencies: Record<string, string> } = {
    devDependencies: { "@testing-library/react": "^16.1.0" },
  };
  assert.deepEqual(ensureScaffoldToolingPeers(pkg), [
    "@testing-library/dom@^10.0.0 (devDependencies; expliziter Tooling-Peer)",
  ]);
  assert.equal(pkg.devDependencies["@testing-library/dom"], "^10.0.0");
  assert.deepEqual(ensureScaffoldToolingPeers(pkg), []);
});

test("bindet bekannte Router-Gegenstücke nur für die jeweilige Zielrichtung", () => {
  const reactPkg: { dependencies: Record<string, string> } = { dependencies: {} };
  assert.deepEqual(ensureFrameworkCounterpartDeps(reactPkg, "react", ["vue-router"]), [
    "react-router-dom@^6.30.2 (dependencies; Gegenstück zu vue-router)",
  ]);
  assert.equal(reactPkg.dependencies["react-router-dom"], "^6.30.2");

  const vuePkg: { dependencies: Record<string, string> } = { dependencies: {} };
  assert.deepEqual(ensureFrameworkCounterpartDeps(vuePkg, "vue", ["react-router-dom"]), [
    "vue-router@^4.5.1 (dependencies; Gegenstück zu react-router-dom)",
  ]);
  assert.equal(vuePkg.dependencies["vue-router"], "^4.5.1");
  assert.deepEqual(ensureFrameworkCounterpartDeps(vuePkg, "vue", ["vue-router"]), []);
});

test("Vorinstallationsmodus greift bei fehlendem Cache nicht auf npm zurück", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deps-prewarmed-"));
  try {
    const logger = new Logger();
    assert.equal(
      setupNodeModules(scaffold(root, "a"), "react", path.join(root, "cache"), logger, {
        allowInstall: false,
      }),
      false,
    );
    assert.match(logger.text(), /vorinstallierter Cache fehlt/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("verlinkt nur einen vollständigen persistenten Cache derselben Schlüsselversion", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deps-persistent-cache-"));
  try {
    const target = scaffold(root, "a");
    const key = depKey(target);
    const cache = path.join(root, "cache", `${FRAMEWORK_DEP_CACHE_SCHEMA}-react-${key}`);
    fs.mkdirSync(path.join(cache, "node_modules", "react"), { recursive: true });
    fs.writeFileSync(path.join(cache, "node_modules", "react", "package.json"), "{}");
    fs.writeFileSync(
      path.join(cache, "cache.json"),
      JSON.stringify({
        schemaVersion: FRAMEWORK_DEP_CACHE_SCHEMA,
        key,
        targetFramework: "react",
      }),
    );

    const logger = new Logger();
    assert.equal(
      setupNodeModules(target, "react", path.join(root, "cache"), logger, { allowInstall: false }),
      true,
    );
    assert.equal(fs.lstatSync(path.join(target, "node_modules")).isSymbolicLink(), true);
    assert.match(logger.text(), /persistenter Cache verlinkt/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pnpm-catalog-Ranges werden aufgelöst, Workspace-Protokolle bleiben unauflösbar", () => {
  assert.equal(resolveDepRange("^2.1.8"), "^2.1.8");
  assert.equal(resolveDepRange("catalog:types"), "*");
  assert.equal(resolveDepRange("catalog:", "20.11.0"), "20.11.0");
  assert.equal(resolveDepRange("workspace:^"), null);
  assert.equal(resolveDepRange("link:../shared"), null);
  assert.equal(resolveDepRange("file:../shared"), null);
  assert.equal(resolveDepRange("portal:../shared"), null);
});

test("Scaffold-package.json wird um Protokoll-Ranges und Dubletten bereinigt", () => {
  const pkg = {
    dependencies: { "@types/node": "catalog:types", vitest: "5.0.0", dayjs: "^1.11.13" },
    devDependencies: { vitest: "^2.1.8" },
  };
  const result = sanitizeScaffoldPackage(pkg, { "@types/node": "22.10.2" });

  assert.deepEqual(result.unresolvable, []);
  assert.deepEqual(pkg.dependencies, { "@types/node": "22.10.2", dayjs: "^1.11.13" });
  assert.deepEqual(pkg.devDependencies, { vitest: "^2.1.8" });
  assert.equal(result.changed.length, 2);

  const workspacePkg = { dependencies: { "@app/shared": "workspace:^" } };
  assert.deepEqual(sanitizeScaffoldPackage(workspacePkg).unresolvable, [
    "@app/shared (workspace:^)",
  ]);
});

test("Node-Builtins landen nie im Dependency-Plan", () => {
  for (const spec of ["node:stream", "node:test", "fs", "path/posix", "worker_threads", "test"])
    assert.equal(isNodeBuiltin(spec), true, spec);
  assert.equal(isNodeBuiltin("dayjs"), false);

  const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "deps-builtin-"));
  try {
    fs.writeFileSync(
      path.join(bundleDir, "thirdparty.json"),
      JSON.stringify({
        deps: [
          { name: "stream", version: "*", frameworkCoupled: false },
          { name: "dayjs", version: "catalog:default", frameworkCoupled: false },
        ],
      }),
    );
    const ctx = {
      bundleDir,
      agnosticFiles: [
        {
          rel: "src/a.ts",
          content:
            'import { Readable } from "node:stream";\nimport "stream";\nimport dayjs from "dayjs";\n',
        },
      ],
      testsBundle: [],
    } as unknown as BundleContext;

    const plan = scaffoldDepPlan(ctx);
    assert.deepEqual(plan.unresolvable, []);
    assert.deepEqual(plan.runtime, { dayjs: "*" });
  } finally {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
});

test("Cache-Eintrag mit fehlendem direkt deklariertem Paket gilt nicht als Treffer", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deps-incomplete-cache-"));
  try {
    const target = scaffold(root, "a");
    const key = depKey(target);
    const cache = path.join(root, "cache", `${FRAMEWORK_DEP_CACHE_SCHEMA}-react-${key}`);
    fs.mkdirSync(path.join(cache, "node_modules"), { recursive: true });
    fs.writeFileSync(
      path.join(cache, "cache.json"),
      JSON.stringify({ schemaVersion: FRAMEWORK_DEP_CACHE_SCHEMA, key, targetFramework: "react" }),
    );
    assert.deepEqual(missingDirectDeps(target, path.join(cache, "node_modules")), ["react"]);

    const logger = new Logger();
    assert.equal(
      setupNodeModules(target, "react", path.join(root, "cache"), logger, { allowInstall: false }),
      false,
    );
    assert.equal(fs.existsSync(path.join(target, "node_modules")), false);
    assert.match(logger.text(), /Cache unvollständig \(fehlt: react\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("jest-dom ab Version 7 bekommt @testing-library/dom als Peer, ältere nicht", () => {
  const neu: { devDependencies: Record<string, string> } = {
    devDependencies: { "@testing-library/jest-dom": "^7.0.1" },
  };
  assert.deepEqual(ensureScaffoldToolingPeers(neu), [
    "@testing-library/dom@^10.0.0 (devDependencies; expliziter Tooling-Peer)",
  ]);
  const alt: { devDependencies: Record<string, string> } = {
    devDependencies: { "@testing-library/jest-dom": "^6.6.3" },
  };
  assert.deepEqual(ensureScaffoldToolingPeers(alt), []);
  assert.equal(alt.devDependencies["@testing-library/dom"], undefined);
});

test("user-event bekommt den Testing-Library-DOM-Peer auch ohne @testing-library/react", () => {
  const pkg: { devDependencies: Record<string, string> } = {
    devDependencies: { "@testing-library/user-event": "^14.5.2" },
  };
  assert.deepEqual(ensureScaffoldToolingPeers(pkg), [
    "@testing-library/dom@^10.0.0 (devDependencies; expliziter Tooling-Peer)",
  ]);
});

test("Install-Umgebung entfernt nur das Webstorage-Flag aus NODE_OPTIONS", () => {
  const env = frameworkInstallEnv("/cache", {
    NODE_OPTIONS: "--max-old-space-size=4096 --no-experimental-webstorage",
    PATH: "/bin",
  });
  assert.equal(env.NODE_OPTIONS, "--max-old-space-size=4096");
  assert.equal(env.PATH, "/bin");
  assert.equal(env.npm_config_cache, path.join("/cache", "npm-downloads"));
  assert.equal(
    "NODE_OPTIONS" in frameworkInstallEnv("/c", { NODE_OPTIONS: "--no-experimental-webstorage" }),
    false,
  );
});

function jestDomBundle(targetFw: "vue" | "react", testContent: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deps-jest-dom-"));
  fs.mkdirSync(path.join(root, "target_scaffold"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "target_scaffold", "package.json"),
    JSON.stringify({ devDependencies: { vitest: "^2.1.8" } }),
  );
  fs.writeFileSync(
    path.join(root, "thirdparty.json"),
    JSON.stringify({ deps: [{ name: "@testing-library/jest-dom", version: "6.9.1" }] }),
  );
  return {
    root,
    ctx: {
      bundleDir: root,
      scaffold: path.join(root, "target_scaffold"),
      targetFw,
      testsBundle: [{ rel: "src/A.test.tsx", content: testContent }],
    } as unknown as BundleContext,
  };
}

test("jest-dom-Matcher ohne jest-dom-Import werden im Vue-Ziel global registriert", () => {
  const usesMatchers = "expect(screen.getByRole('radio')).toBeChecked();\n";
  const { root, ctx } = jestDomBundle("vue", usesMatchers);
  try {
    assert.equal(needsJestDomSetup(ctx), true);
    assert.equal(ensureJestDomSetup(ctx, new Logger()), true);
    const pkg = JSON.parse(fs.readFileSync(path.join(ctx.scaffold, "package.json"), "utf8"));
    assert.equal(pkg.devDependencies["@testing-library/jest-dom"], "6.9.1");
    assert.equal(
      fs.readFileSync(path.join(ctx.scaffold, "src/__harness__/jest-dom-setup.ts"), "utf8"),
      "import '@testing-library/jest-dom/vitest';\n",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  for (const [fw, content] of [
    ["react", usesMatchers],
    ["vue", `import '@testing-library/jest-dom';\n${usesMatchers}`],
    ["vue", "expect(wrapper.text()).toBe('x');\n"],
  ] as const) {
    const bundle = jestDomBundle(fw, content);
    try {
      assert.equal(ensureJestDomSetup(bundle.ctx, new Logger()), false);
      assert.equal(fs.existsSync(path.join(bundle.ctx.scaffold, "src/__harness__")), false);
    } finally {
      fs.rmSync(bundle.root, { recursive: true, force: true });
    }
  }
});

test("Namens-Guard sperrt nur Pakete des Quell-Frameworks", () => {
  assert.equal(sourceFrameworkNamed("@react-pdf/layout", "vue"), false);
  assert.equal(sourceFrameworkNamed("@vueuse/core", "vue"), true);
  assert.equal(sourceFrameworkNamed("vue-router", "vue"), true);
  assert.equal(sourceFrameworkNamed("react-dom", "react"), true);
  assert.equal(sourceFrameworkNamed("vue-demi", "react"), false);
  assert.equal(sourceFrameworkNamed("dayjs", "react"), false);
});
