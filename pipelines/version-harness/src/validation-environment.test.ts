import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "vitest";
import {
  HARNESS_NODE_HEAP_MB,
  configureValidationPackageCaches,
  isWorkspaceRoot,
  lernaBootstrapScript,
  pnpmLockfileMajor,
  readNodeDeclaration,
  readNodeSassVersion,
  resolvePackageBinary,
  resolvePackageManagerRoot,
  validationProcessEnvironment,
  withHarnessNodeHeap,
  withoutNodeDumpOptions,
  workspaceBuildScript,
} from "./validation-environment.js";

test("liest Volta und explizite Node-Versionen aus CI-Konfigurationen", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-node-declaration-"));
  fs.mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ engines: { node: ">=12" }, volta: { node: "16.20.2" } }),
  );
  fs.writeFileSync(
    path.join(root, ".github", "workflows", "test.yml"),
    "strategy:\n  matrix:\n    node_version: [14, 16, 18]\n",
  );
  const declaration = readNodeDeclaration(root, { commitDate: "2022-06-18T00:00:00Z" });
  assert.equal(declaration.voltaNode, "16.20.2");
  assert.deepEqual(declaration.ciNodeVersions, ["14", "16", "18"]);
});

test("liest dreiteilige Node-Pins einer CI-Matrix ohne Patchnummer als Major", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-node-matrix-patch-"));
  fs.mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), "{}\n");
  fs.writeFileSync(
    path.join(root, ".github", "workflows", "ci.yml"),
    "strategy:\n  matrix:\n    node-version: [20.5.1, '18.12.x', v16.20.2]\n",
  );
  assert.deepEqual(readNodeDeclaration(root).ciNodeVersions, ["20", "18", "16"]);
});

test("liest Node-Versionen aus lokalen zusammengesetzten GitHub-Actions", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-node-composite-action-"));
  fs.mkdirSync(path.join(root, ".github", "actions", "install"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ engines: { node: ">=18" } }));
  fs.writeFileSync(
    path.join(root, ".github", "actions", "install", "action.yml"),
    "runs:\n  using: composite\n  steps:\n    - uses: actions/setup-node@v4\n      with:\n        node-version: 18\n",
  );
  const declaration = readNodeDeclaration(root, { commitDate: "2024-04-18T00:00:00Z" });
  assert.deepEqual(declaration.ciNodeVersions, ["18"]);
});

test("erkennt historische LTS-Aliase in CircleCI", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-node-lts-"));
  fs.mkdirSync(path.join(root, ".circleci"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ engines: { node: ">=12" } }));
  fs.writeFileSync(path.join(root, ".circleci", "config.yml"), "image: circleci/node:lts\n");
  assert.equal(readNodeDeclaration(root).ciUsesLts, true);
});

test("liest einen expliziten Node-Pin aus dem Repository-Dockerfile", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-node-dockerfile-"));
  fs.writeFileSync(path.join(root, "package.json"), "{}\n");
  fs.writeFileSync(
    path.join(root, "Dockerfile"),
    "FROM docker.io/node:16.15.0-alpine\nRUN npm run all:ci\n",
  );
  assert.deepEqual(readNodeDeclaration(root).ciNodeVersions, ["16"]);
});

test("installiert am nächsten Lockfile-Anker statt blind am Repository-Root", () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), "vh-package-root-"));
  const packageDir = path.join(tree, "packages", "ui");
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(tree, "package.json"), "{}\n");
  fs.writeFileSync(path.join(packageDir, "package.json"), "{}\n");
  assert.equal(resolvePackageManagerRoot(tree, packageDir), packageDir);
  fs.writeFileSync(path.join(tree, "yarn.lock"), "# yarn lockfile v1\n");
  assert.equal(resolvePackageManagerRoot(tree, packageDir), tree);
  fs.writeFileSync(path.join(packageDir, "package-lock.json"), "{}\n");
  assert.equal(resolvePackageManagerRoot(tree, packageDir), packageDir);
});

test("erkennt einen lockfilelosen deklarierten Workspace als Installationsanker", () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), "vh-workspace-root-"));
  const packageDir = path.join(tree, "packages", "ui");
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(tree, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
  fs.writeFileSync(path.join(packageDir, "package.json"), "{}\n");
  assert.equal(resolvePackageManagerRoot(tree, packageDir), tree);
});

test("behandelt einen Lerna-Root trotz paketlokalem Lockfile als Installationsanker", () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), "vh-lerna-root-"));
  const packageDir = path.join(tree, "packages", "ui");
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(
    path.join(tree, "package.json"),
    JSON.stringify({
      scripts: {
        "bootstrap:ci": "lerna bootstrap --ci",
        "build-packages": "lerna run build",
      },
    }),
  );
  fs.writeFileSync(path.join(tree, "lerna.json"), JSON.stringify({ packages: ["packages/*"] }));
  fs.writeFileSync(path.join(tree, "package-lock.json"), "{}\n");
  fs.writeFileSync(path.join(packageDir, "package.json"), "{}\n");
  fs.writeFileSync(path.join(packageDir, "package-lock.json"), "{}\n");

  assert.equal(resolvePackageManagerRoot(tree, packageDir), tree);
  assert.equal(lernaBootstrapScript(tree), "bootstrap:ci");
  assert.equal(workspaceBuildScript(tree), "build-packages");
});

test("erkennt pnpm-Workspaces, nx und turbo als Monorepo-Wurzeln", () => {
  const markers = ["pnpm-workspace.yaml", "nx.json", "turbo.json", "lerna.json"];
  for (const marker of markers) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-workspace-marker-"));
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ scripts: { build: "nx run-many -t build" } }),
    );
    assert.equal(isWorkspaceRoot(root), false);
    fs.writeFileSync(path.join(root, marker), "\n");
    assert.equal(isWorkspaceRoot(root), true);
    assert.equal(workspaceBuildScript(root), "build");
  }
});

test("wählt das spezifischste Paket-Vorbauskript eines Workspace", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-workspace-build-"));
  fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      scripts: { build: "vite build", "build:libs": "pnpm -r build", prepare: "husky" },
    }),
  );
  assert.equal(workspaceBuildScript(root), "build:libs");

  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      scripts: { build: "vite build", "build-deps": "lerna run build --include-dependencies" },
    }),
  );
  assert.equal(workspaceBuildScript(root), "build-deps");

  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { prepare: "husky" } }),
  );
  assert.equal(workspaceBuildScript(root), "prepare");

  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { lint: "eslint ." } }),
  );
  assert.equal(workspaceBuildScript(root), undefined);
});

test("liest die Lockfile-Major eines pnpm-Repositorystands", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-pnpm-lockfile-"));
  assert.equal(pnpmLockfileMajor(root), undefined);
  fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n\nsettings:\n");
  assert.equal(pnpmLockfileMajor(root), 9);
  fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: 5.4\n\nspecifiers:\n");
  assert.equal(pnpmLockfileMajor(root), 5);
});

test("setzt für öffentliche Registry-Konfigurationen einen leeren NPM-Token-Platzhalter", () => {
  const env = validationProcessEnvironment({ PATH: "/bin" });
  assert.equal(env.NPM_TOKEN, "");
  assert.equal(env.CI, "true");
  assert.equal(env.NPM_CONFIG_USERCONFIG, "/dev/null");
  assert.equal(validationProcessEnvironment({ NPM_TOKEN: "explicit" }).NPM_TOKEN, "explicit");
});

test("unterdrückt die caniuse-lite-Altersmeldung von browserslist", () => {
  // Sage/carbon bricht bei „caniuse-lite is outdated" auf stderr ab.
  assert.equal(validationProcessEnvironment({ PATH: "/bin" }).BROWSERSLIST_IGNORE_OLD_DATA, "1");
  assert.equal(
    validationProcessEnvironment({ BROWSERSLIST_IGNORE_OLD_DATA: "" }).BROWSERSLIST_IGNORE_OLD_DATA,
    "1",
  );
});

test("setzt kein --v8-pool-size in NODE_OPTIONS und erhält bestehende Optionen", () => {
  const options = (
    validationProcessEnvironment({ NODE_OPTIONS: "--enable-source-maps" }).NODE_OPTIONS ?? ""
  )
    .split(/\s+/)
    .filter(Boolean);

  assert(options.includes("--enable-source-maps"));
  // Worker-Threads lehnen die Prozessoption in NODE_OPTIONS ab und brechen den Testlauf sofort ab.
  assert.deepEqual(
    options.filter((option) => option.startsWith("--v8-pool-size")),
    [],
  );

  const geerbt = (
    validationProcessEnvironment({ NODE_OPTIONS: "--v8-pool-size=16" }).NODE_OPTIONS ?? ""
  )
    .split(/\s+/)
    .filter(Boolean);
  assert.deepEqual(
    geerbt.filter((option) => option.startsWith("--v8-pool-size")),
    ["--v8-pool-size=16"],
  );
});

test("kapselt Paketmanager-Caches im Prozess-Scratch", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vh-package-caches-"));
  const env: NodeJS.ProcessEnv = {};
  configureValidationPackageCaches(root, env);

  assert.equal(env.npm_config_cache, path.join(root, "npm-cache"));
  assert.equal(env.YARN_CACHE_FOLDER, path.join(root, "yarn-cache"));
  assert.equal(env.pnpm_config_store_dir, path.join(root, "pnpm-store"));
  assert.equal(env.COREPACK_HOME, path.join(root, "corepack"));
  for (const directory of Object.values(env)) {
    assert.equal(fs.statSync(directory!).isDirectory(), true);
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test("bevorzugt ein paketlokales Runner-Binary vor dem Workspace-Binary", () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), "vh-package-binary-"));
  const packageDir = path.join(tree, "packages", "ui");
  const packageBinary = path.join(packageDir, "node_modules", ".bin", "jest");
  const workspaceBinary = path.join(tree, "node_modules", ".bin", "jest");
  fs.mkdirSync(path.dirname(packageBinary), { recursive: true });
  fs.mkdirSync(path.dirname(workspaceBinary), { recursive: true });
  fs.writeFileSync(packageBinary, "");
  fs.writeFileSync(workspaceBinary, "");
  assert.equal(resolvePackageBinary(packageDir, tree, "jest"), packageBinary);
  fs.rmSync(packageBinary);
  assert.equal(resolvePackageBinary(packageDir, tree, "jest"), workspaceBinary);
});

test("Harness setzt ein kontrolliertes Heaplimit und ersetzt geerbte Werte", () => {
  const env = withHarnessNodeHeap({
    NODE_OPTIONS: "--trace-warnings --max-old-space-size=4096",
  });
  assert.equal(env.NODE_OPTIONS, `--trace-warnings --max-old-space-size=${HARNESS_NODE_HEAP_MB}`);
});

test("ein ausdrücklicher Heap-Deckel ersetzt Harness-Standard und geerbten Wert", () => {
  assert.equal(
    withHarnessNodeHeap({ NODE_OPTIONS: "--trace-warnings --max_old_space_size=8192" }, 2048)
      .NODE_OPTIONS,
    "--trace-warnings --max-old-space-size=2048",
  );
  const options = validationProcessEnvironment({ NODE_OPTIONS: "" }, 2048).NODE_OPTIONS ?? "";
  assert.match(options, /--max-old-space-size=2048/);
  assert.doesNotMatch(options, new RegExp(`--max-old-space-size=${HARNESS_NODE_HEAP_MB}`));
});

test("entfernt Node-Schalter, die Dumps und Berichte auf Platte schreiben", () => {
  const env = withoutNodeDumpOptions({
    NODE_OPTIONS:
      "--heapsnapshot-near-heap-limit=3 --max-old-space-size=2048 --report-on-fatalerror " +
      "--heap-prof --require /x/preload.cjs --diagnostic-dir=/work --cpu-prof",
  });
  assert.equal(env.NODE_OPTIONS, "--max-old-space-size=2048 --require /x/preload.cjs");
});

test("Validierungsumgebung übernimmt Heaplimit und isoliert npm-Userkonfiguration", () => {
  const env = validationProcessEnvironment({
    NODE_OPTIONS: "",
    npm_config_allow_scripts: "legacy",
  });
  assert.match(
    env.NODE_OPTIONS ?? "",
    new RegExp(
      `^--max-old-space-size=${HARNESS_NODE_HEAP_MB} --require \\S+cpu-limit-preload\\.cjs$`,
    ),
  );
  assert.equal(env.CI, "true");
  assert.equal(env.NPM_CONFIG_USERCONFIG, "/dev/null");
  assert.equal(env.npm_config_allow_scripts, undefined);
});

test("Validierungsumgebung hängt den CPU-Deckel genau einmal ein", () => {
  const env = validationProcessEnvironment({ NODE_OPTIONS: "" });
  const preloads = (env.NODE_OPTIONS ?? "").match(/cpu-limit-preload\.cjs/g) ?? [];
  assert.equal(preloads.length, 1);
  assert.equal(fs.existsSync((env.NODE_OPTIONS ?? "").split(/\s+/).at(-1)!), true);
  assert.equal(env.VH_CPU_LIMIT, "2");
  assert.equal(env.GOMAXPROCS, "2");
  assert.equal(env.UV_THREADPOOL_SIZE, "2");
  const again = validationProcessEnvironment(env);
  assert.equal((again.NODE_OPTIONS ?? "").match(/cpu-limit-preload\.cjs/g)?.length, 1);
  assert.match(
    again.NODE_OPTIONS ?? "",
    new RegExp(`--max-old-space-size=${HARNESS_NODE_HEAP_MB}`),
  );
});

test("CPU-Deckel wirkt in Kindprozessen für CommonJS und ESM", () => {
  const preload = (validationProcessEnvironment({ NODE_OPTIONS: "" }).NODE_OPTIONS ?? "")
    .split(/\s+/)
    .at(-1)!;
  const run = (args: string[], limit?: string): string =>
    spawnSync(process.execPath, ["-r", preload, ...args], {
      encoding: "utf8",
      env: limit ? { ...process.env, VH_CPU_LIMIT: limit } : process.env,
    }).stdout.trim();
  assert.equal(
    run(["-e", "console.log(require('os').cpus().length, require('os').availableParallelism())"]),
    "2 2",
  );
  assert.equal(
    run(
      ["-e", "console.log(require('os').cpus().length, require('os').availableParallelism())"],
      "1",
    ),
    "1 1",
  );
  assert.equal(
    run([
      "--input-type=module",
      "-e",
      "import { cpus } from 'node:os'; console.log(cpus().length)",
    ]),
    "2",
  );
});

test("liest die node-sass-Version aus Manifest und Lockfile", () => {
  const root = fs.mkdtempSync(path.join("/var/tmp", "vh-node-sass-"));
  try {
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ devDependencies: { "node-sass": "^4.14.1" } }),
    );
    assert.equal(readNodeSassVersion(root), "^4.14.1");

    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ devDependencies: {} }));
    fs.writeFileSync(
      path.join(root, "yarn.lock"),
      '# yarn lockfile v1\n\nnode-sass@^4.14.1:\n  version "4.14.1"\n  resolved "https://example.invalid"\n',
    );
    assert.equal(readNodeSassVersion(root), "4.14.1");

    fs.rmSync(path.join(root, "yarn.lock"));
    fs.writeFileSync(
      path.join(root, "package-lock.json"),
      JSON.stringify({ packages: { "node_modules/node-sass": { version: "6.0.1" } } }),
    );
    assert.equal(readNodeSassVersion(root), "6.0.1");

    fs.rmSync(path.join(root, "package-lock.json"));
    assert.equal(readNodeSassVersion(root), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
