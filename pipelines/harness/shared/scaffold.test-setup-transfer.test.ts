import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "vitest";
import type { BundleContext } from "./bundle.js";
import { ensureJestDomSetup, needsJestDomSetup, registerPortedJestDom } from "./deps.js";
import { Logger } from "./io.js";
import { writeProjectConfig } from "./scaffold.js";
import {
  adaptSetupFile,
  HAPPY_DOM_RANGE,
  harnessSetupContent,
  testSetupTransfer,
  transferEnvironment,
  writeTestSetupTransfer,
} from "./test-setup-transfer.js";
import {
  TEST_SETUP_TRANSFER_SCHEMA,
  type TestSetupTransfer,
} from "../../extractor/src/test-setup-schema.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function transfer(overrides: Partial<TestSetupTransfer> = {}): TestSetupTransfer {
  return {
    schemaVersion: TEST_SETUP_TRANSFER_SCHEMA,
    environment: null,
    environmentSource: null,
    globals: {},
    globalsSources: [],
    setupFiles: [],
    files: [],
    sideEffectImports: [],
    jestDom: false,
    jestGlobal: false,
    eventViewShim: false,
    assets: [],
    testingLibraryConfig: {},
    packages: {},
    skipped: [],
    sources: [],
    ...overrides,
  };
}

function bundle(
  meta: unknown,
  files: Record<string, string> = {},
  targetFw: "react" | "vue" = "react",
): BundleContext {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "test-setup-transfer-"));
  roots.push(root);
  const all: Record<string, string> = {
    "target_scaffold/package.json": JSON.stringify({ devDependencies: { vitest: "^2.1.8" } }),
    ...files,
  };
  for (const [rel, content] of Object.entries(all)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return {
    bundleDir: root,
    scaffold: path.join(root, "target_scaffold"),
    targetFw,
    aliases: [],
    meta,
    testsBundle: [],
  } as unknown as BundleContext;
}

function viteConfig(ctx: BundleContext): string {
  writeProjectConfig(ctx);
  return fs.readFileSync(path.join(ctx.scaffold, "vite.config.ts"), "utf8");
}

function scaffoldPackage(ctx: BundleContext): any {
  return JSON.parse(fs.readFileSync(path.join(ctx.scaffold, "package.json"), "utf8"));
}

test("Alt-Bündel ohne Transfer: kein Schreibzugriff, Vitest-Konfiguration unverändert", () => {
  const ctx = bundle({ testSetup: { clearMocks: true } });
  const before = viteConfig(ctx);
  assert.deepEqual(writeTestSetupTransfer(ctx, new Logger()), []);
  assert.equal(fs.existsSync(path.join(ctx.scaffold, "src/__harness__")), false);
  assert.equal(viteConfig(ctx), before);
  assert.match(
    before,
    /test: \{ environment: 'jsdom', globals: true, clearMocks: true, exclude: \[[^\]]*\], css: \{/,
  );
  assert.equal(before.includes("setupFiles"), false);
});

test("leerer Transfer erzeugt dieselbe Konfiguration wie ein Alt-Bündel", () => {
  const legacy = viteConfig(bundle({ testSetup: { clearMocks: true } }));
  const ctx = bundle({ testSetup: { clearMocks: true, transfer: transfer() } });
  assert.deepEqual(writeTestSetupTransfer(ctx), []);
  assert.equal(viteConfig(ctx), legacy);
});

test("unbekanntes Transfer-Schema wird abgelehnt", () => {
  assert.throws(
    () => testSetupTransfer({ meta: { testSetup: { transfer: { schemaVersion: "x" } } } }),
    /unbekanntes Schema/,
  );
});

test("F1: Setup-Dateien werden kopiert, angepasst und in fester Reihenfolge eingetragen", () => {
  const ctx = bundle(
    {
      testSetup: {
        transfer: transfer({
          setupFiles: ["tests/setup.ts"],
          files: ["tests/helper.ts", "tests/setup.ts"],
          sideEffectImports: ["whatwg-fetch"],
          jestGlobal: true,
          jestDom: true,
          packages: { "@googlemaps/jest-mocks": "2.22.8", "whatwg-fetch": "3.6.20" },
        }),
      },
    },
    {
      "test_setup/files/tests/setup.ts": `import '@testing-library/jest-dom';\nimport { helper } from './helper';\nbeforeEach(() => jest.clearAllMocks());\n`,
      "test_setup/files/tests/helper.ts": `export const helper = 1;\n`,
      "thirdparty.json": JSON.stringify({ deps: [] }),
    },
  );
  const written = writeTestSetupTransfer(ctx, new Logger());
  assert.deepEqual(written.sort(), [
    "src/__harness__/harness-setup.ts",
    "src/__harness__/setup-imports.ts",
    "src/__harness__/setup/tests/helper.ts",
    "src/__harness__/setup/tests/setup.ts",
  ]);
  const setup = fs.readFileSync(
    path.join(ctx.scaffold, "src/__harness__/setup/tests/setup.ts"),
    "utf8",
  );
  assert.ok(setup.startsWith("// @ts-nocheck\n"));
  assert.equal(setup.includes("import '@testing-library/jest-dom'"), false);
  assert.equal(ensureJestDomSetup(ctx, new Logger()), true);
  const config = viteConfig(ctx);
  assert.ok(
    config.includes(
      `setupFiles: ["./src/__harness__/harness-setup.ts","./src/__harness__/jest-dom-setup.ts","./src/__harness__/setup-imports.ts","./src/__harness__/setup/tests/setup.ts"]`,
    ),
    config,
  );
  const dev = scaffoldPackage(ctx).devDependencies;
  assert.equal(dev["@googlemaps/jest-mocks"], "2.22.8");
  assert.equal(dev["whatwg-fetch"], "3.6.20");
  assert.equal(dev["@testing-library/jest-dom"], "^6.6.3");
  // idempotent
  writeTestSetupTransfer(ctx);
  assert.equal(viteConfig(ctx), config);
});

test("F4/F6: Harness-Setup mit jest-Shim, Globals und Event-Shim", () => {
  assert.equal(harnessSetupContent(transfer()), null);
  assert.match(harnessSetupContent(transfer({ setupFiles: ["setup.js"] }))!, /jest: jestShim/);
  const content = harnessSetupContent(
    transfer({ jestGlobal: true, globals: { __DEV__: true }, eventViewShim: true }),
  )!;
  assert.ok(content.startsWith("// @ts-nocheck\n"));
  assert.match(content, /import \{ vi \} from 'vitest';/);
  assert.match(content, /Object\.assign\(globalThis, \{ jest: jestShim \}\)/);
  assert.match(content, /Object\.assign\(globalThis, \{"__DEV__":true\}\)/);
  assert.match(content, /'MouseEvent'/);
  const globalsOnly = harnessSetupContent(transfer({ globals: { __V__: "1" } }))!;
  assert.equal(globalsOnly.includes("import { vi }"), false);
  const happy = harnessSetupContent(transfer({ environment: "happy-dom", eventViewShim: true }));
  assert.equal(happy, null);
});

test("F6: Event-Shim akzeptiert view: globalThis und erhält instanceof", () => {
  const content = harnessSetupContent(transfer({ eventViewShim: true }))!;
  const body = content
    .replace(/^\/\/.*$/gm, "")
    .replace(/ as any/g, "")
    .replace(/\??: (?:string|any|unknown)/g, "");
  const scope: Record<string, unknown> = {};
  class UIEvent {
    view: unknown;
    constructor(_type: string, init?: { view?: unknown }) {
      if (init?.view !== undefined && init.view !== null) throw new TypeError("view");
      this.view = init?.view ?? null;
    }
  }
  scope.UIEvent = UIEvent;
  new Function("globalThis", body)(scope);
  const Shim = scope.UIEvent as typeof UIEvent;
  const event = new Shim("x", { view: scope });
  assert.equal(event.view, null);
  assert.ok(event instanceof UIEvent);
  assert.ok(new UIEvent("y") instanceof Shim);
});

test("F1: Testing-Library-configure läuft über die Variante des Scaffolds", () => {
  const config = { testIdAttribute: "data-role" };
  const content = harnessSetupContent(
    transfer({ testingLibraryConfig: config }),
    "@testing-library/vue",
  )!;
  assert.match(
    content,
    /import \{ configure as configureTestingLibrary \} from '@testing-library\/vue';/,
  );
  assert.match(content, /configureTestingLibrary\(\{"testIdAttribute":"data-role"\}\);/);

  const vueOnly = bundle({ testSetup: { transfer: transfer({ testingLibraryConfig: config }) } });
  writeTestSetupTransfer(vueOnly);
  assert.equal(scaffoldPackage(vueOnly).devDependencies["@testing-library/dom"], "^10.4.0");
  const setup = fs.readFileSync(
    path.join(vueOnly.scaffold, "src/__harness__/harness-setup.ts"),
    "utf8",
  );
  assert.match(setup, /from '@testing-library\/dom'/);
  assert.ok(viteConfig(vueOnly).includes("./src/__harness__/harness-setup.ts"));

  const react = bundle(
    { testSetup: { transfer: transfer({ testingLibraryConfig: config }) } },
    {
      "target_scaffold/package.json": JSON.stringify({
        devDependencies: { vitest: "^2.1.8", "@testing-library/react": "^16.0.0" },
      }),
    },
  );
  writeTestSetupTransfer(react);
  assert.equal(scaffoldPackage(react).devDependencies["@testing-library/dom"], undefined);
  assert.match(
    fs.readFileSync(path.join(react.scaffold, "src/__harness__/harness-setup.ts"), "utf8"),
    /from '@testing-library\/react'/,
  );
});

test("F5: happy-dom nur mit Abhängigkeit im Scaffold", () => {
  const ctx = bundle({ testSetup: { transfer: transfer({ environment: "happy-dom" }) } });
  assert.equal(transferEnvironment(ctx), "jsdom");
  writeTestSetupTransfer(ctx);
  assert.equal(scaffoldPackage(ctx).devDependencies["happy-dom"], HAPPY_DOM_RANGE);
  assert.equal(HAPPY_DOM_RANGE, "~20.9.0");
  assert.equal(transferEnvironment(ctx), "happy-dom");
  assert.match(viteConfig(ctx), /test: \{ environment: 'happy-dom', globals: true/);
});

test("F5b: älterer happy-dom-Pin im Scaffold wird gehoben, ohne happy-dom-Umgebung nicht", () => {
  const scaffoldPkg = JSON.stringify({
    devDependencies: { vitest: "^2.1.8", "happy-dom": "^15.11.7" },
  });
  const ctx = bundle(
    { testSetup: { transfer: transfer({ environment: "happy-dom" }) } },
    { "target_scaffold/package.json": scaffoldPkg },
  );
  writeTestSetupTransfer(ctx);
  assert.equal(scaffoldPackage(ctx).devDependencies["happy-dom"], HAPPY_DOM_RANGE);

  const jsdom = bundle(
    { testSetup: { transfer: transfer({}) } },
    { "target_scaffold/package.json": scaffoldPkg },
  );
  writeTestSetupTransfer(jsdom);
  assert.equal(scaffoldPackage(jsdom).devDependencies["happy-dom"], "^15.11.7");
});

test("F7: Assets werden paket-relativ ins Scaffold kopiert, vorhandene Dateien bleiben", () => {
  const ctx = bundle(
    {
      testSetup: {
        transfer: transfer({ assets: ["src/__tests__/1.gif", "src/docs.mdx"] }),
      },
    },
    {
      "test_setup/assets/src/__tests__/1.gif": "GIF89a",
      "test_setup/assets/src/docs.mdx": "neu",
      "target_scaffold/src/docs.mdx": "vorhanden",
    },
  );
  assert.deepEqual(writeTestSetupTransfer(ctx), ["src/__tests__/1.gif"]);
  assert.equal(fs.readFileSync(path.join(ctx.scaffold, "src/__tests__/1.gif"), "utf8"), "GIF89a");
  assert.equal(fs.readFileSync(path.join(ctx.scaffold, "src/docs.mdx"), "utf8"), "vorhanden");
});

test("adaptSetupFile entfernt jest-dom-Seiteneffekte und setzt ts-nocheck nur für TS", () => {
  const source = `import '@testing-library/jest-dom/extend-expect';\nrequire("@testing-library/jest-dom");\nimport { x } from '@testing-library/jest-dom/matchers';\n`;
  const js = adaptSetupFile("setup.js", source);
  assert.equal(js.includes("extend-expect'"), false);
  assert.equal(js.includes('require("@testing-library/jest-dom")'), false);
  assert.ok(js.includes("@testing-library/jest-dom/matchers"));
  assert.equal(js.startsWith("// @ts-nocheck"), false);
  assert.ok(adaptSetupFile("setup.ts", "").startsWith("// @ts-nocheck\n"));
});

test("adaptSetupFile ersetzt Importe inerter Werkzeuge durch No-ops", () => {
  const adapted = adaptSetupFile(
    "setup.js",
    `import { jestPreviewConfigure as cfg } from 'jest-preview';\nimport 'jest-preview';\nimport { enableFetchMocks } from 'jest-fetch-mock';\ncfg({});\n`,
  );
  assert.match(adapted, /^const cfg = \(\(\) => undefined\);/m);
  assert.equal(adapted.includes("from 'jest-preview'"), false);
  assert.equal(adapted.includes("import 'jest-preview'"), false);
  assert.ok(adapted.includes("import { enableFetchMocks } from 'jest-fetch-mock';"));
  new Function(adapted.replace(/^import .*$/m, "").replace("cfg({});", "cfg({}); return 1;"));
});

function portedBundle(portedContent: string, withJestDom: boolean): BundleContext {
  const ctx = bundle(
    {},
    {
      "target_scaffold/package.json": JSON.stringify({
        devDependencies: {
          vitest: "^2.1.8",
          ...(withJestDom ? { "@testing-library/jest-dom": "^6.6.3" } : {}),
        },
      }),
      "target_scaffold/src/A.test.tsx": portedContent,
      "thirdparty.json": JSON.stringify({ deps: [] }),
    },
  );
  return Object.assign(ctx, {
    specBundle: [{ rel: "src/A.spec.ts", content: "" }],
    helperBundle: [],
    targetTestRel: () => "src/A.test.tsx",
    srcToTarget: (rel: string) => rel,
  });
}

test("F3: portierte React-Tests mit Matchern ohne Import lösen jest-dom-Registrierung aus", () => {
  const matchers = "expect(screen.getByRole('button')).toBeInTheDocument();\n";
  const ctx = portedBundle(matchers, true);
  assert.equal(needsJestDomSetup(ctx), true);
  assert.equal(registerPortedJestDom(ctx, new Logger()), true);
  assert.equal(registerPortedJestDom(ctx, new Logger()), false);
  assert.ok(viteConfig(ctx).includes("./src/__harness__/jest-dom-setup.ts"));

  const imported = portedBundle(`import '@testing-library/jest-dom';\n${matchers}`, true);
  assert.equal(needsJestDomSetup(imported), false);

  const noDependency = portedBundle(matchers, false);
  assert.equal(registerPortedJestDom(noDependency, new Logger()), false);
  assert.equal(fs.existsSync(path.join(noDependency.scaffold, "src/__harness__")), false);
});

test("F3: jest-dom < 6 im Scaffold wird über extend-expect registriert", () => {
  const ctx = portedBundle("expect(el).toBeInTheDocument();\n", false);
  const pkgPath = path.join(ctx.scaffold, "package.json");
  fs.writeFileSync(
    pkgPath,
    JSON.stringify({
      devDependencies: { vitest: "^2.1.8", "@testing-library/jest-dom": "5.10.1" },
    }),
  );
  assert.equal(registerPortedJestDom(ctx, new Logger()), true);
  assert.equal(
    fs.readFileSync(path.join(ctx.scaffold, "src/__harness__/jest-dom-setup.ts"), "utf8"),
    "import '@testing-library/jest-dom/extend-expect';\n",
  );
});

test("F3: jest-dom aus dem Original-Setup registriert auch ohne Matcher im Port", () => {
  const ctx = bundle(
    { testSetup: { transfer: transfer({ jestDom: true }) } },
    {
      "thirdparty.json": JSON.stringify({ deps: [] }),
    },
  );
  assert.equal(needsJestDomSetup(ctx), true);
  assert.equal(ensureJestDomSetup(ctx, new Logger()), true);
});

test("F3: Matcher in einem portierten Test-Helfer lösen die Registrierung auch im Vue-Ziel aus", () => {
  const ctx = portedBundle("import { renderHelper } from './helper';\n", true);
  fs.writeFileSync(
    path.join(ctx.scaffold, "src/helper.ts"),
    "export const check = (el: Element) => expect(el).toHaveRole('button');\n",
  );
  Object.assign(ctx, {
    targetFw: "vue",
    testsBundle: [],
    helperBundle: [{ rel: "src/helper.ts", content: "" }],
  });
  assert.equal(needsJestDomSetup(ctx), true);
  assert.equal(ensureJestDomSetup(ctx, new Logger(), { allowDependencyChange: false }), true);
});

test("F3: eigenes expect.extend mit denselben Matchernamen gilt als Registrierung", () => {
  const eigen = portedBundle(
    "expect.extend({ toHaveClass(received, name) { return { pass: true, message: () => '' }; } });\n" +
      "expect(el).toHaveClass('a');\n",
    true,
  );
  assert.equal(needsJestDomSetup(eigen), false);

  const fremd = portedBundle(
    "expect.extend({ toMatchImage() { return { pass: true, message: () => '' }; } });\n" +
      "expect(el).toHaveClass('a');\n",
    true,
  );
  assert.equal(needsJestDomSetup(fremd), true);
});

test("Vitest-Plugins aus dem Setup folgen der Vitest-Version des Scaffolds", () => {
  const ctx = bundle({
    testSetup: {
      transfer: transfer({
        sideEffectImports: ["@vitest/web-worker"],
        packages: { "@vitest/web-worker": "3.2.4" },
      }),
    },
  });
  writeTestSetupTransfer(ctx);
  assert.equal(scaffoldPackage(ctx).devDependencies["@vitest/web-worker"], "^2.1.8");
});

test("Dokument-URL des Originals (Jest-Standard) landet in environmentOptions.jsdom", () => {
  const url = { value: "http://localhost/", file: "jest", quelle: "jest-standard" as const };
  const jest = bundle({ testSetup: { transfer: transfer({ testUrl: url }) } });
  assert.match(
    viteConfig(jest),
    /environmentOptions: \{ jsdom: \{ url: "http:\/\/localhost\/" \} \}/,
  );
  const vitestStandard = bundle({
    testSetup: { transfer: transfer({ testUrl: { ...url, value: "http://localhost:3000" } }) },
  });
  assert.doesNotMatch(viteConfig(vitestStandard), /environmentOptions/);
  const ohneFeld = bundle({ testSetup: { transfer: transfer() } });
  assert.doesNotMatch(viteConfig(ohneFeld), /environmentOptions/);
  const happy = bundle(
    { testSetup: { transfer: transfer({ testUrl: url, environment: "happy-dom" }) } },
    {
      "target_scaffold/package.json": JSON.stringify({ devDependencies: { "happy-dom": "^15" } }),
    },
  );
  assert.doesNotMatch(viteConfig(happy), /environmentOptions/);
});
