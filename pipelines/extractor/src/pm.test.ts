import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import {
  availableNodeRuntimes,
  browserProjectExclusions,
  ciTimezone,
  detectRunner,
  isUnitTestScript,
  outputTail,
  pinnedNodeRuntime,
  pmCommand,
  repoRuntimeEnv,
  requestedNodeMajor,
  selectNodeRuntime,
  testRunLocation,
} from "./pm.js";

const roots: string[] = [];

function repository(options: {
  packageManager?: string;
  pnpmLockVersion?: string;
  yarnLock?: boolean;
  engines?: string;
  enginesNpm?: string;
  enginesPnpm?: string;
  nvmrc?: string;
}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ma-pm-test-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, ".git"));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      packageManager: options.packageManager,
      engines:
        options.engines || options.enginesNpm || options.enginesPnpm
          ? { node: options.engines, npm: options.enginesNpm, pnpm: options.enginesPnpm }
          : undefined,
    }),
  );
  if (options.nvmrc !== undefined) fs.writeFileSync(path.join(root, ".nvmrc"), options.nvmrc);
  if (options.pnpmLockVersion)
    fs.writeFileSync(
      path.join(root, "pnpm-lock.yaml"),
      `lockfileVersion: '${options.pnpmLockVersion}'\n`,
    );
  if (options.yarnLock) fs.writeFileSync(path.join(root, "yarn.lock"), "");
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test("pinnt npm ohne packageManager reproduzierbar auf npm 10", () => {
  assert.deepEqual(pmCommand(repository({})), {
    cmd: "npx",
    prefix: ["-y", "npm@10.9.4"],
    name: "npm",
    installArgs: ["install"],
  });
});

test("folgt einem engines.npm ab Major 11", () => {
  assert.deepEqual(pmCommand(repository({ enginesNpm: ">=11" })).prefix, ["-y", "npm@11"]);
  assert.deepEqual(pmCommand(repository({ enginesNpm: ">=9" })).prefix, ["-y", "npm@10.9.4"]);
});

test("leitet pnpm aus der Lockfile-Version ab", () => {
  assert.deepEqual(pmCommand(repository({ pnpmLockVersion: "6.0" })), {
    cmd: "npx",
    prefix: ["-y", "pnpm@8"],
    name: "pnpm",
    installArgs: ["install"],
  });
});

test("engines.pnpm schlägt die Lockfile-Ableitung", () => {
  const strenger = repository({ pnpmLockVersion: "9.0", enginesPnpm: "^10.0.0" });
  assert.deepEqual(pmCommand(strenger).prefix, ["-y", "pnpm@10"]);
  const laxer = repository({ pnpmLockVersion: "9.0", enginesPnpm: ">=8" });
  assert.deepEqual(pmCommand(laxer).prefix, ["-y", "pnpm@8"]);
});

test("hängt für Yarn Classic --ignore-engines an den Install an", () => {
  assert.deepEqual(pmCommand(repository({ yarnLock: true })), {
    cmd: "npx",
    prefix: ["-y", "yarn@1.22.22"],
    name: "yarn",
    installArgs: ["install", "--ignore-engines"],
  });
  assert.deepEqual(pmCommand(repository({ packageManager: "yarn@1.22.19" })).installArgs, [
    "install",
    "--ignore-engines",
  ]);
});

test("nimmt pnpm 10 für Lockfile 9.0 mit reiner Settings-Workspace-Datei", () => {
  const root = repository({ pnpmLockVersion: "9.0" });
  fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "onlyBuiltDependencies:\n  - esbuild\n");
  assert.deepEqual(pmCommand(root).prefix, ["-y", "pnpm@10"]);
  fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
  assert.deepEqual(pmCommand(root).prefix, ["-y", "pnpm@9"]);
});

test("wählt pnpm, wenn eine pnpm-workspace.yaml Pakete listet", () => {
  const root = repository({});
  fs.writeFileSync(path.join(root, "package-lock.json"), "{}\n");
  fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/**'\n");
  assert.deepEqual(pmCommand(root), {
    cmd: "npx",
    prefix: ["-y", "pnpm@10"],
    name: "pnpm",
    installArgs: ["install"],
  });
});

test("startet Yarn Berry über das veröffentlichte CLI-Paket", () => {
  assert.deepEqual(
    pmCommand(
      repository({
        packageManager:
          "yarn@4.10.3+sha512.c38cafb5c7bb273f3926d04e55e1d8c9dfa7d9c3ea1f36a4868fa028b9e5f72298f0b7f401ad5eb921749eb012eb1c3bb74bf7503df3ee43fd600d14a018266f",
      }),
    ),
    {
      cmd: "npx",
      prefix: ["-y", "@yarnpkg/cli-dist@4.10.3"],
      name: "yarn",
      installArgs: ["install"],
    },
  );
});

test("verwendet für alte unpinned pnpm-Lockfiles Node 18", () => {
  const env = repoRuntimeEnv(repository({ pnpmLockVersion: "5.4" }));
  assert.match(env.PATH ?? "", /^\/home\/ubuntu\/\.nvm\/versions\/node\/v18\.20\.8\/bin:/);
});

/** Fake-nvm-Wurzel mit leeren node-Binaries; MA_NVM_DIR macht die Matrix testbar. */
function nvmFixture(versions: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ma-nvm-test-"));
  roots.push(root);
  for (const version of versions) {
    const bin = path.join(root, "versions", "node", version, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "node"), "");
  }
  return root;
}

function withNvm<T>(nvmDir: string, run: () => T): T {
  const previous = process.env.MA_NVM_DIR;
  process.env.MA_NVM_DIR = nvmDir;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.MA_NVM_DIR;
    else process.env.MA_NVM_DIR = previous;
  }
}

test("outputTail liefert für leere Ausgaben einen leeren String", () => {
  assert.equal(outputTail("", ""), "");
  assert.equal(outputTail(null, undefined), "");
});

test("outputTail nimmt die letzten Zeilen, stderr vor stdout", () => {
  const tail = outputTail("out1\nout2", "err1\n\nerr2", 3);
  assert.equal(tail, "err2\nout1\nout2");
});

test("outputTail kürzt vom Anfang auf das Zeichenlimit", () => {
  const tail = outputTail("", Array.from({ length: 10 }, (_, i) => `zeile${i}`).join("\n"), 10, 20);
  assert.equal(tail.length, 20);
  assert.ok(tail.endsWith("zeile9"));
});

test("liest den Node-Major aus engines und .nvmrc", () => {
  assert.equal(requestedNodeMajor(repository({ engines: ">= 20 <24" })), 20);
  assert.equal(requestedNodeMajor(repository({ engines: "22.x" })), 22);
  assert.equal(requestedNodeMajor(repository({ engines: "^24.15.x" })), 24);
  assert.equal(requestedNodeMajor(repository({ engines: ">=18" })), 18);
  assert.equal(requestedNodeMajor(repository({ engines: ">=8.x" })), 8);
  assert.equal(requestedNodeMajor(repository({ nvmrc: "v22\n" })), 22);
  assert.equal(requestedNodeMajor(repository({ nvmrc: "lts/*\n" })), null);
});

test("wählt bei fehlendem Major die nächsthöhere installierte Laufzeit", () => {
  const nvm = nvmFixture(["v18.20.8", "v20.20.2", "v24.20.0", "v26.8.1"]);
  withNvm(nvm, () => {
    assert.equal(availableNodeRuntimes().size, 4);
    assert.equal(selectNodeRuntime(repository({ engines: "22.x" })).major, 24);
    assert.equal(selectNodeRuntime(repository({ engines: ">= 20 <24" })).major, 20);
    assert.equal(selectNodeRuntime(repository({ yarnLock: true })).major, null);
    assert.equal(selectNodeRuntime(repository({ engines: ">=26" })).major, null);
  });
});

test("ein pnpm-7-Pin schlägt den Node-Wunsch des Repos", () => {
  const nvm = nvmFixture(["v18.20.8", "v20.20.2", "v24.20.0", "v26.8.1"]);
  withNvm(nvm, () => {
    const pin = selectNodeRuntime(
      repository({ engines: ">= 20 <24", packageManager: "pnpm@7.9.0" }),
    );
    assert.equal(pin.major, 18);
    assert.match(pin.reason, /legacy package manager/);
    const lock = selectNodeRuntime(repository({ engines: "22.x", pnpmLockVersion: "5.4" }));
    assert.equal(lock.major, 18);
    assert.match(lock.reason, /legacy package manager/);
  });
});

function workspaceFixture(options: {
  rootConfig: boolean;
  rootConfigBody?: string;
  packageTestScript?: boolean;
  packageConfig?: boolean;
}): {
  root: string;
  pkg: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ma-pm-test-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, ".git"));
  fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "root", devDependencies: { vitest: "^2.0.0" } }),
  );
  if (options.rootConfig)
    fs.writeFileSync(
      path.join(root, "vitest.config.ts"),
      options.rootConfigBody ?? "export default {}\n",
    );
  const pkg = path.join(root, "packages", "hooks");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({
      name: "hooks",
      scripts: options.packageTestScript ? { test: "vitest run" } : undefined,
    }),
  );
  if (options.packageConfig)
    fs.writeFileSync(path.join(pkg, "vitest.config.ts"), "export default {}\n");
  return { root, pkg };
}

test("testRunLocation bleibt im Paket, wenn es ein eigenes Test-Script hat", () => {
  const { pkg } = workspaceFixture({ rootConfig: true, packageTestScript: true });
  assert.deepEqual(testRunLocation(pkg), {
    cwd: pkg,
    scope: "package",
    pathFilter: null,
    reason: "eigenes Test-Script",
  });
});

test("testRunLocation läuft im Workspace-Root, wenn das Paket keine eigene Konfiguration hat", () => {
  const { root, pkg } = workspaceFixture({ rootConfig: true });
  const loc = testRunLocation(pkg);
  assert.equal(loc.cwd, root);
  assert.equal(loc.scope, "workspace-root");
  assert.equal(loc.pathFilter, "packages/hooks");
});

test("testRunLocation bleibt im Paket, wenn auch der Root keine Runner-Konfiguration hat", () => {
  const { pkg } = workspaceFixture({ rootConfig: false });
  const loc = testRunLocation(pkg);
  assert.equal(loc.cwd, pkg);
  assert.equal(loc.scope, "package");
  assert.equal(loc.pathFilter, null);
});

test("testRunLocation läuft im Root, wenn dieser das Paket als Vitest-Projekt beansprucht", () => {
  const { root, pkg } = workspaceFixture({
    rootConfig: true,
    rootConfigBody: "export default { test: { projects: ['packages/*/vitest.config.ts'] } }\n",
    packageConfig: true,
  });
  const loc = testRunLocation(pkg);
  assert.equal(loc.cwd, root);
  assert.equal(loc.scope, "workspace-root");
  assert.equal(loc.pathFilter, "packages/hooks");
});

test("testRunLocation bleibt im Paket mit eigener Config, wenn der Root keine Projekte definiert", () => {
  const { pkg } = workspaceFixture({ rootConfig: true, packageConfig: true });
  assert.equal(testRunLocation(pkg).scope, "package");
});

test("browserProjectExclusions sammelt die Browser-Mode-Projekte", () => {
  const { root } = workspaceFixture({
    rootConfig: true,
    rootConfigBody: `
import { playwright } from '@vitest/browser/providers/playwright'
export default {
  test: {
    projects: [
      { test: { name: 'browser', browser: { enabled: true, provider: playwright } } },
    ],
  },
}
`,
  });
  assert.deepEqual(browserProjectExclusions(root), ["browser"]);
});

function workflowFixture(content: string | null, engines?: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ma-pm-test-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, ".git"));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "fixture", engines: engines ? { node: engines } : undefined }),
  );
  if (content !== null) {
    fs.mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(root, ".github", "workflows", "ci.yml"), content);
  }
  return root;
}

test("ciTimezone liest eine TZ-Env aus dem Workflow", () => {
  assert.equal(ciTimezone(workflowFixture("env:\n  TZ: 'UTC-1'\n")), "UTC-1");
  assert.equal(ciTimezone(workflowFixture("env:\n  TZ: Asia/Shanghai\n")), "Asia/Shanghai");
});

test("ciTimezone erkennt die set-timezone-Action", () => {
  assert.equal(
    ciTimezone(
      workflowFixture(
        "steps:\n  - uses: szenius/set-timezone@v2\n    with:\n      timezoneLinux: x\n",
      ),
    ),
    null,
  );
  assert.equal(
    ciTimezone(workflowFixture("steps:\n  - run: set-timezone Europe/Berlin\n")),
    "Europe/Berlin",
  );
});

test("ciTimezone liefert ohne Workflows null", () => {
  assert.equal(ciTimezone(workflowFixture(null)), null);
});

test("liest den Node-Major aus der CI-Matrix", () => {
  const matrix = workflowFixture(
    "jobs:\n  test:\n    strategy:\n      matrix:\n        node-version: [18.x, 20, 22]\n",
  );
  assert.equal(requestedNodeMajor(matrix), 22);
  const liste = workflowFixture(
    "jobs:\n  test:\n    strategy:\n      matrix:\n        node:\n          - 20\n          - 24.x\n          - 26\n",
  );
  assert.equal(requestedNodeMajor(liste), 24);
});

test("der CI-Workflow schlägt die engines-Untergrenze", () => {
  const root = workflowFixture(
    "steps:\n  - uses: actions/setup-node@v4\n    with:\n      node-version: 24.x\n",
    ">=18",
  );
  assert.equal(requestedNodeMajor(root), 24);
  const nvm = nvmFixture(["v18.20.8", "v20.20.2", "v24.20.0"]);
  withNvm(nvm, () => {
    const choice = selectNodeRuntime(root);
    assert.equal(choice.major, 24);
    assert.match(choice.reason, /ci-workflow/);
  });
});

test("Ausdrücke statt Versionen im Workflow fallen auf engines zurück", () => {
  assert.equal(
    requestedNodeMajor(
      workflowFixture(
        "jobs:\n  test:\n    steps:\n      - with:\n          node-version: ${{ matrix.node }}\n",
        ">= 20 <24",
      ),
    ),
    20,
  );
});

test("feste Node-Major: exakter Treffer, sonst die nächsthöhere, sonst keine", () => {
  const nvm = fs.mkdtempSync(path.join(os.tmpdir(), "ma-nvm-test-"));
  roots.push(nvm);
  for (const version of ["v20.11.0", "v20.19.4", "v24.1.0"]) {
    const bin = path.join(nvm, "versions", "node", version, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "node"), "");
  }
  const bin = (version: string) => path.join(nvm, "versions", "node", version, "bin");
  assert.deepEqual(pinnedNodeRuntime(20, nvm), { major: 20, bin: bin("v20.19.4") });
  assert.deepEqual(pinnedNodeRuntime(22, nvm), { major: 24, bin: bin("v24.1.0") });
  assert.deepEqual(pinnedNodeRuntime(26, nvm), { major: null, bin: null });
});

test("browserProjectExclusions lässt das Projekt vor dem Browser-Projekt stehen", () => {
  const { root } = workspaceFixture({
    rootConfig: true,
    rootConfigBody: `
import { playwright } from '@vitest/browser-playwright'
export default {
  test: {
    projects: [
      { extends: true, test: { name: 'unit', environment: 'jsdom', include: ['src/**/*.test.tsx'] } },
      {
        extends: true,
        test: { name: 'storybook', browser: { enabled: true, provider: 'playwright' } },
      },
    ],
  },
}
`,
  });
  assert.deepEqual(browserProjectExclusions(root), ["storybook"]);
});

function runnerFixture(options: {
  dependencies: Record<string, string>;
  rootBins?: string[];
}): string {
  const { root, pkg } = workspaceFixture({ rootConfig: false });
  fs.writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "hooks", devDependencies: options.dependencies }),
  );
  for (const name of options.rootBins ?? []) {
    fs.mkdirSync(path.join(root, "node_modules", ".bin"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", ".bin", name), "");
  }
  return pkg;
}

test("detectRunner: die eigene Angabe schlägt ein im Root installiertes Binary", () => {
  const pkg = runnerFixture({ dependencies: { jest: "^29.0.0" }, rootBins: ["vitest", "jest"] });
  assert.equal(detectRunner(pkg), "jest");
  assert.equal(
    detectRunner(runnerFixture({ dependencies: { "@vitest/coverage-v8": "^2.0.0" } })),
    "vitest",
  );
});

test("detectRunner: ohne eigene Angabe entscheidet das installierte Binary", () => {
  assert.equal(detectRunner(runnerFixture({ dependencies: {}, rootBins: ["jest"] })), "jest");
  assert.throws(() => detectRunner(runnerFixture({ dependencies: {} })), /Runner nicht erkennbar/);
});

test("isUnitTestScript: fremde Runner und E2E-Werkzeuge zählen nicht", () => {
  assert.equal(isUnitTestScript("vitest run"), true);
  assert.equal(isUnitTestScript("rc-test"), true);
  assert.equal(isUnitTestScript("nyc ava"), false);
  assert.equal(isUnitTestScript("mocha && jest"), true);
  assert.equal(isUnitTestScript("playwright test"), false);
  assert.equal(isUnitTestScript("vitest && cypress run"), false);
  assert.equal(isUnitTestScript(undefined), false);
});

function nestedPackageFixture(testScript: string): { root: string; pkg: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ma-pm-test-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, ".git"));
  fs.writeFileSync(path.join(root, "yarn.lock"), "");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "root" }));
  fs.writeFileSync(path.join(root, "jest.config.js"), "module.exports = {}\n");
  const pkg = path.join(root, "shell");
  fs.mkdirSync(pkg);
  fs.writeFileSync(path.join(pkg, "yarn.lock"), "");
  fs.writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "shell", scripts: { test: testScript } }),
  );
  return { root, pkg };
}

test("testRunLocation nimmt die Konfiguration über einem Paket mit eigener Lockdatei", () => {
  const { root, pkg } = nestedPackageFixture("nyc ava");
  const loc = testRunLocation(pkg);
  assert.equal(loc.cwd, root);
  assert.equal(loc.scope, "workspace-root");
  assert.equal(loc.pathFilter, "shell");
});

test("testRunLocation bleibt im Paket mit eigener Lockdatei und eigenem jest-Skript", () => {
  const { pkg } = nestedPackageFixture("jest");
  assert.equal(testRunLocation(pkg).cwd, pkg);
});

test("liest den Node-Major aus einer env-Variable des Workflows", () => {
  const root = workflowFixture(
    'env:\n  NODE_VERSION: "22"\njobs:\n  test:\n    steps:\n      - uses: actions/setup-node@v4\n' +
      "        with:\n          node-version: ${{ env.NODE_VERSION }}\n",
    ">=18",
  );
  assert.equal(requestedNodeMajor(root), 22);
});
