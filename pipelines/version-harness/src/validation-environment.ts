import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimePackageManager } from "./node-runtime.js";
import type { NodeDeclaration } from "./test-runner.js";

const LOCKFILES = ["pnpm-lock.yaml", "yarn.lock", "package-lock.json", "npm-shrinkwrap.json"];
export const HARNESS_NODE_HEAP_MB = 5_120;

export function detectPackageManager(root: string): RuntimePackageManager {
  if (fs.existsSync(path.join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(root, "yarn.lock"))) return "yarn";
  if (
    fs.existsSync(path.join(root, "package-lock.json")) ||
    fs.existsSync(path.join(root, "npm-shrinkwrap.json"))
  ) {
    return "npm-ci";
  }
  return "npm";
}

export function withHarnessNodeHeap(
  base: NodeJS.ProcessEnv = process.env,
  heapMb: number = HARNESS_NODE_HEAP_MB,
): NodeJS.ProcessEnv {
  const existing = (base.NODE_OPTIONS ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .filter((option) => !/^--max[-_]old[-_]space[-_]size(?:=|$)/i.test(option));
  return {
    ...base,
    NODE_OPTIONS: [...existing, `--max-old-space-size=${heapMb}`].join(" "),
  };
}

const NODE_DUMP_OPTION = /^--(?:heapsnapshot-|heap-prof|cpu-prof|report-|diagnostic-dir)/i;

/** Entfernt Node-Schalter, die Heap-Snapshots, Profile oder Diagnoseberichte auf Platte schreiben. */
export function withoutNodeDumpOptions(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = (base.NODE_OPTIONS ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .filter((option) => !NODE_DUMP_OPTION.test(option));
  return { ...base, NODE_OPTIONS: kept.join(" ") };
}

function readOptional(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function ciConfigurationTexts(root: string): string[] {
  const files = [
    "Dockerfile",
    ".travis.yml",
    ".travis.yaml",
    "azure-pipelines.yml",
    "azure-pipelines.yaml",
    ".circleci/config.yml",
    ".circleci/config.yaml",
  ];
  const appendYamlFiles = (directory: string): void => {
    try {
      for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
        const relative = path.join(directory, entry.name);
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          appendYamlFiles(relative);
        } else if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) {
          files.push(relative);
        }
      }
    } catch {
      // Die jeweilige GitHub-Actions-Konfiguration ist optional.
    }
  };
  appendYamlFiles(path.join(".github", "workflows"));
  appendYamlFiles(path.join(".github", "actions"));
  return files
    .map((file) => readOptional(path.join(root, file)))
    .filter((value): value is string => value !== undefined);
}

export function readNodeDeclaration(
  root: string,
  options: { commitDate?: string; includeCi?: boolean } = {},
): NodeDeclaration {
  let pkg: any = {};
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  } catch {
    // Die aufrufende Validierung prüft package.json separat.
  }
  const ciTexts = options.includeCi === false ? [] : ciConfigurationTexts(root);
  const ciNodeVersions: string[] = [];
  let ciUsesLts = false;
  for (const text of ciTexts) {
    ciUsesLts ||=
      /(?:node-version|node_version|NODE_VERSION)\s*:\s*["']?(?:lts|lts\/\*|\*)["']?|(?:circleci|cimg|library)\/node:lts\b/i.test(
        text,
      );
    for (const match of text.matchAll(
      /(?:node-version|node_version|NODE_VERSION)\s*:\s*["']?v?(\d+)(?:\.x|\.\d+(?:\.\d+)?)?["']?/gi,
    )) {
      ciNodeVersions.push(match[1]);
    }
    for (const match of text.matchAll(/(?:circleci|cimg|library)\/node:v?(\d+)(?:\.|\b)/gi)) {
      ciNodeVersions.push(match[1]);
    }
    for (const match of text.matchAll(
      /^\s*FROM\s+(?:--platform=\S+\s+)?(?:[\w.-]+(?::\d+)?\/)*node:v?(\d+)(?:\.|\b)/gim,
    )) {
      ciNodeVersions.push(match[1]);
    }
    for (const match of text.matchAll(
      /(?:node-version|node_version|NODE_VERSION)\s*:\s*\[([^\]]+)\]/gi,
    )) {
      // Dreiteilige Pins (`[20.5.1]`) vollständig verbrauchen; sonst wird die Patchnummer zur Major.
      for (const value of match[1].matchAll(/v?(\d+)(?:\.(?:x|\d+))*/gi)) {
        ciNodeVersions.push(value[1]);
      }
    }
  }
  return {
    nvmrc: readOptional(path.join(root, ".nvmrc")),
    nodeVersion: readOptional(path.join(root, ".node-version")),
    voltaNode: typeof pkg?.volta?.node === "string" ? pkg.volta.node : undefined,
    ciNodeVersions: [...new Set(ciNodeVersions)],
    ciUsesLts,
    engineRange: typeof pkg?.engines?.node === "string" ? pkg.engines.node : undefined,
    commitDate: options.commitDate,
  };
}

export function resolvePackageManagerRoot(tree: string, packageDir: string): string {
  // Lerna-Repositories besitzen häufig zusätzlich paketlokale Lockfiles. Ihre Pakete werden
  // trotzdem erst durch den im Repository-Root dokumentierten Bootstrap miteinander verknüpft.
  let ancestor = packageDir;
  while (ancestor === tree || ancestor.startsWith(tree + path.sep)) {
    if (fs.existsSync(path.join(ancestor, "lerna.json"))) return ancestor;
    if (ancestor === tree) break;
    ancestor = path.dirname(ancestor);
  }

  let current = packageDir;
  let workspaceRoot: string | undefined;
  while (current === tree || current.startsWith(tree + path.sep)) {
    if (LOCKFILES.some((file) => fs.existsSync(path.join(current, file)))) return current;
    if (!workspaceRoot) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(current, "package.json"), "utf8"));
        if (pkg?.workspaces || fs.existsSync(path.join(current, "pnpm-workspace.yaml"))) {
          workspaceRoot = current;
        }
      } catch {
        // Kein Workspace-Manifest an diesem Vorfahren.
      }
    }
    if (current === tree) break;
    current = path.dirname(current);
  }
  return workspaceRoot ?? packageDir;
}

export function lernaBootstrapScript(root: string): string | undefined {
  if (!fs.existsSync(path.join(root, "lerna.json"))) return undefined;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    if (typeof pkg?.scripts?.["bootstrap:ci"] === "string") return "bootstrap:ci";
    if (typeof pkg?.scripts?.bootstrap === "string") return "bootstrap";
  } catch {
    // Ein unlesbares Root-Manifest wird von der späteren Installation diagnostiziert.
  }
  return undefined;
}

const WORKSPACE_MARKERS = ["lerna.json", "pnpm-workspace.yaml", "nx.json", "turbo.json"];

/** Workspace-/Monorepo-Wurzel: npm-/Yarn-Workspaces oder ein Topologie-Werkzeug im Root. */
export function isWorkspaceRoot(root: string): boolean {
  if (WORKSPACE_MARKERS.some((file) => fs.existsSync(path.join(root, file)))) return true;
  try {
    return Boolean(
      JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))?.workspaces,
    );
  } catch {
    return false;
  }
}

/**
 * [DECISION/setup] Root-Skripte, die konservativ als Paket-Vorbau eines Workspace gelten. Die Liste
 * ist bewusst namensbasiert: ein generischer `build` folgt erst nach den spezifischen Paketbauten,
 * `bootstrap`/`prepare` erst danach, weil sie häufiger reine Installationsschritte sind.
 */
const WORKSPACE_BUILD_SCRIPTS = [
  "build-packages",
  "build:packages",
  "build-deps",
  "build:deps",
  "build:libs",
  "build",
  "bootstrap",
  "prepare",
];

export function workspaceBuildScript(root: string): string | undefined {
  if (!isWorkspaceRoot(root)) return undefined;
  try {
    const scripts = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))?.scripts;
    return WORKSPACE_BUILD_SCRIPTS.find((name) => typeof scripts?.[name] === "string");
  } catch {
    // Ein fehlendes Root-Buildskript ist ein regulärer historischer Reproduzierbarkeitsfall.
  }
  return undefined;
}

/**
 * node-sass-Version des Repositorystands: Manifest des Paketroots vor dem Lockfile-Eintrag. Die
 * aufgelöste Lockfile-Version ist die verbindlichere Angabe, das Manifest die leichter lesbare.
 */
export function readNodeSassVersion(root: string): string | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    const declared = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) }["node-sass"];
    if (typeof declared === "string" && /\d/.test(declared)) return declared;
  } catch {
    // Ohne lesbares Manifest bleibt das Lockfile.
  }
  const packageLock = readOptional(path.join(root, "package-lock.json"));
  if (packageLock) {
    try {
      const parsed = JSON.parse(packageLock);
      const version =
        parsed?.packages?.["node_modules/node-sass"]?.version ??
        parsed?.dependencies?.["node-sass"]?.version;
      if (typeof version === "string") return version;
    } catch {
      // Unlesbares Lockfile wird wie ein fehlendes behandelt.
    }
  }
  const yarnLock = readOptional(path.join(root, "yarn.lock"));
  const yarnVersion = yarnLock?.match(/^"?node-sass@[^\n]*:\n(?:[^\n]*\n)*?\s+version "([^"]+)"/m);
  if (yarnVersion) return yarnVersion[1];
  const pnpmLock = readOptional(path.join(root, "pnpm-lock.yaml"));
  return pnpmLock?.match(/\/node-sass[@/](\d+\.\d+\.\d+)/)?.[1];
}

/** Aus `lockfileVersion` abgeleitete pnpm-Major des Repositorystands. */
export function pnpmLockfileMajor(root: string): number | undefined {
  try {
    const declared = fs
      .readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8")
      .slice(0, 200)
      .match(/^lockfileVersion:\s*['"]?(\d+)/m);
    return declared ? Number(declared[1]) : undefined;
  } catch {
    return undefined;
  }
}

/** Deckelt die Kernzahl, nach der Testrunner, esbuild und libuv ihre Worker planen. */
export const VALIDATION_CPU_LIMIT = 2;

const CPU_LIMIT_PRELOAD = fileURLToPath(new URL("./cpu-limit-preload.cjs", import.meta.url));

function withCpuLimitPreload(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const existing = (base.NODE_OPTIONS ?? "").split(/\s+/).filter(Boolean);
  const preloaded = existing.some((option, index) =>
    option === CPU_LIMIT_PRELOAD
      ? existing[index - 1] === "--require"
      : option === `--require=${CPU_LIMIT_PRELOAD}`,
  );
  return {
    ...base,
    NODE_OPTIONS: preloaded
      ? existing.join(" ")
      : [...existing, "--require", CPU_LIMIT_PRELOAD].join(" "),
  };
}

export const HEARTBEAT_PRELOAD = fileURLToPath(new URL("./heartbeat-preload.cjs", import.meta.url));
export const HEARTBEAT_DIR_VARIABLE = "VH_HEARTBEAT_DIR";

/**
 * Adds the heartbeat preload to `NODE_OPTIONS` and names the directory its processes write to.
 * `NODE_OPTIONS` is split on whitespace and honours quotes, so such a preload path cannot be
 * passed through it. The two-token `--require <path>` form is used because Node 8 rejects
 * `--require=<path>` in `NODE_OPTIONS`.
 */
export function withHeartbeatPreload(
  base: NodeJS.ProcessEnv,
  heartbeatDir: string,
  preloadPath: string = HEARTBEAT_PRELOAD,
): NodeJS.ProcessEnv {
  if (/[\s"'\\]/.test(preloadPath)) {
    throw new Error(
      `heartbeat preload path must not contain whitespace, quotes or backslashes: ${JSON.stringify(preloadPath)}`,
    );
  }
  if (!path.isAbsolute(preloadPath) || !path.isAbsolute(heartbeatDir)) {
    throw new Error("heartbeat preload path and heartbeat directory must be absolute");
  }
  const existing = (base.NODE_OPTIONS ?? "").split(/\s+/).filter(Boolean);
  const preloaded = existing.some((option, index) =>
    option === preloadPath
      ? existing[index - 1] === "--require"
      : option === `--require=${preloadPath}`,
  );
  return {
    ...base,
    NODE_OPTIONS: preloaded
      ? existing.join(" ")
      : [...existing, "--require", preloadPath].join(" "),
    [HEARTBEAT_DIR_VARIABLE]: heartbeatDir,
  };
}

/**
 * npm-Identität des startenden Prozesses (Host-npm bzw. äußeres npx). npm-run-all startet Skripte
 * über `npm_execpath`; unter einer historischen Node-Major lief so das globale npm 11 („npm
 * v11.19.0 is known not to run on Node.js v14", kqito/use-tus). Ohne die Variablen setzt das
 * gepinnte npm eigene Werte, sonst greift das npm aus dem PATH der gewählten Runtime.
 */
export const HOST_NPM_IDENTITY_VARIABLES = [
  "npm_execpath",
  "npm_node_execpath",
  "npm_config_user_agent",
] as const;

export function validationProcessEnvironment(
  base: NodeJS.ProcessEnv = process.env,
  heapMb: number = HARNESS_NODE_HEAP_MB,
): NodeJS.ProcessEnv {
  const limit = String(VALIDATION_CPU_LIMIT);
  const env: NodeJS.ProcessEnv = {
    ...withCpuLimitPreload(withHarnessNodeHeap(base, heapMb)),
    CI: "true",
    // Historische Stände führen ein veraltetes caniuse-lite; browserslist meldet das auf stderr,
    // und manche Build-/Testskripte (Sage/carbon) werten jede stderr-Ausgabe als Abbruch.
    BROWSERSLIST_IGNORE_OLD_DATA: "1",
    NPM_CONFIG_USERCONFIG: "/dev/null",
    // Bekannte Lücke: Skripte, die NODE_OPTIONS selbst überschreiben (rancher:
    // `NODE_OPTIONS=--max_old_space_size=8192 jest …`), verlieren den Preload; dort greift nur
    // das jest-Flag --maxWorkers=2 (bzw. --runInBand). GOMAXPROCS/UV_THREADPOOL_SIZE bleiben wirksam.
    VH_CPU_LIMIT: limit,
    GOMAXPROCS: limit,
    UV_THREADPOOL_SIZE: limit,
  };
  for (const name of HOST_NPM_IDENTITY_VARIABLES) delete env[name];
  delete env.npm_config_allow_scripts;
  delete env.NPM_CONFIG_ALLOW_SCRIPTS;
  // Öffentliche historische Repositories nutzen häufig dieselbe .npmrc wie ihr Releasejob.
  // Yarn 1 bricht bereits beim Parsen eines nicht gesetzten Platzhalters ab; ein leerer Wert
  // lässt öffentliche Registry-Zugriffe dagegen weiterhin anonym laufen.
  if (env.NPM_TOKEN === undefined) env.NPM_TOKEN = "";
  return env;
}

/** Verhindert, dass historische Paketmanager ihre Caches über den gesamten Korpus akkumulieren. */
export function configureValidationPackageCaches(
  tempDir: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const caches = {
    npm_config_cache: path.join(tempDir, "npm-cache"),
    YARN_CACHE_FOLDER: path.join(tempDir, "yarn-cache"),
    pnpm_config_store_dir: path.join(tempDir, "pnpm-store"),
    COREPACK_HOME: path.join(tempDir, "corepack"),
  };
  for (const directory of Object.values(caches)) {
    fs.mkdirSync(directory, { recursive: true });
  }
  Object.assign(env, caches);
}

export function resolvePackageBinary(
  packageDir: string,
  packageManagerRoot: string,
  binary: string,
): string | undefined {
  const packageBinary = path.join(packageDir, "node_modules", ".bin", binary);
  if (fs.existsSync(packageBinary)) return packageBinary;
  const workspaceBinary = path.join(packageManagerRoot, "node_modules", ".bin", binary);
  return fs.existsSync(workspaceBinary) ? workspaceBinary : undefined;
}
