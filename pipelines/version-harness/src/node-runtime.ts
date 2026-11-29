import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  HOST_NPM_IDENTITY_VARIABLES,
  pnpmLockfileMajor,
  resolvePackageManagerRoot,
} from "./validation-environment.js";
import { olderCompatibleLtsMajors, type NodeResolution } from "./test-runner.js";
import { declaredPackageManager, isYarnBerry, localYarnPath } from "./yarn-runtime.js";

export type RuntimePackageManager = "pnpm" | "yarn" | "npm-ci" | "npm";
export const HISTORICAL_NODE_FALLBACKS = ["22", "20", "18", "16", "14", "12", "10"] as const;

/**
 * [setup] Höchste Node-Major, für die eine node-sass-Major noch vorgebaute Binaries ausliefert
 * (node-sass README, Abschnitt „Node version support policy"). Darüber übersetzt node-gyp aus dem
 * Quelltext; node-gyp 3.x verlangt dafür python2, das auf dem Ausführungshost nicht existiert.
 */
const NODE_SASS_MAX_NODE_MAJOR = new Map([
  [4, 14],
  [5, 15],
  [6, 16],
  [7, 17],
  [8, 19],
  [9, 20],
]);

/** Obere Node-Schranke aus einer node-sass-Versionsangabe (`^4.14.1`, `4.14.1`, `4`). */
export function nodeSassNodeCeiling(nodeSassVersion: string | undefined): number | undefined {
  const major = Number(nodeSassVersion?.match(/(\d+)/)?.[1]);
  return Number.isInteger(major) ? NODE_SASS_MAX_NODE_MAJOR.get(major) : undefined;
}

/**
 * Senkt eine aus CI/engines abgeleitete Node-Wahl auf die node-sass-Obergrenze. Die Angaben des
 * Repositorys beschreiben seinen CI-Host, nicht die ABI-Verfügbarkeit des nativen Pakets.
 */
export function cappedNodeResolution(
  resolution: NodeResolution | undefined,
  ceiling: number | undefined,
): NodeResolution | undefined {
  if (ceiling === undefined) return resolution;
  if (resolution && Number(resolution.major) <= ceiling) return resolution;
  return { major: String(ceiling), source: "package-native-binding-ceiling" };
}

/** Node-Majors in Versuchsreihenfolge: gewählte Major, danach ältere engines-konforme LTS. */
export function nodeAttemptLadder(
  selection: NodeResolution | undefined,
  engineRange: string | undefined,
  limit: number,
  ceiling?: number,
): string[] {
  const capped = cappedNodeResolution(selection, ceiling);
  if (!capped?.major) return [];
  const ladder = [capped.major, ...olderCompatibleLtsMajors(capped.major, engineRange, limit)];
  return ceiling === undefined ? ladder : ladder.filter((major) => Number(major) <= ceiling);
}

/** Node-Major eines Installationsergebnisses; der ambiente Host-Node liefert bewusst nichts. */
export function installedNodeMajor(node: string | undefined): string | undefined {
  return node?.match(/^node@([\d.]+)/)?.[1];
}

/**
 * Einzige Stelle, an der aus einem Installationsergebnis der Aktivierungsprefix für Build und
 * Tests entsteht. Ohne sie lief der Build eines gepinnten Installs unter dem Host-Node weiter.
 */
export function nodePrefixFor(
  installed: { node: string },
  packageManager: RuntimePackageManager,
  root: string,
): string[] {
  const version = installedNodeMajor(installed.node);
  return version ? (nodeManagerPrefix(version, packageManager, root) ?? []) : [];
}

/**
 * Node-Angabe eines Install-Markers. Altstände ohne belastbares Feld werden aus der Umgebungswahl
 * rekonstruiert; sonst erbte der anschließende Build stillschweigend den Host-Node.
 */
export function markerNodeSpecifier(
  saved: unknown,
  selection?: NodeResolution,
): string | undefined {
  const node = (saved as { node?: unknown } | null)?.node;
  if (typeof node === "string" && /^(?:node@[\d.]+|v\d)/.test(node.trim())) return node.trim();
  return selection?.major ? `node@${selection.major} (rekonstruiert)` : undefined;
}

/**
 * [DECISION/setup] pnpm-Major je Lockfile-Format und die jeweils geforderte Node-Untergrenze. pnpm
 * liest ein Lockfile nur, solange dessen Format zur eigenen Major passt; darum entscheidet der
 * Repositorystand über die pnpm-Major und nicht umgekehrt.
 */
const PNPM_RUNTIMES = [
  { major: 9, lockfileVersion: 9, minimumNodeMajor: 18 },
  { major: 8, lockfileVersion: 6, minimumNodeMajor: 16 },
  { major: 7, lockfileVersion: 5, minimumNodeMajor: 14 },
  { major: 6, lockfileVersion: 0, minimumNodeMajor: 12 },
] as const;

/**
 * pnpm-Major aus `lockfileVersion`, abgesenkt bis sie unter der gewählten Node-Major läuft.
 * Ein explizites `packageManager`-Feld hat Vorrang und wird von den Aufrufern zuerst geprüft.
 */
export function resolvePnpmMajor(tree: string, nodeMajor?: string): string {
  const lockfileVersion = pnpmLockfileMajor(tree);
  const node = Number(nodeMajor?.match(/^\d+/)?.[0] ?? process.versions.node.split(".")[0]);
  const declared =
    lockfileVersion === undefined
      ? PNPM_RUNTIMES[0]
      : (PNPM_RUNTIMES.find((runtime) => lockfileVersion >= runtime.lockfileVersion) ??
        PNPM_RUNTIMES[PNPM_RUNTIMES.length - 1]);
  const compatible = PNPM_RUNTIMES.find(
    (runtime) =>
      runtime.major <= declared.major && Number.isFinite(node) && node >= runtime.minimumNodeMajor,
  );
  return String((compatible ?? PNPM_RUNTIMES[PNPM_RUNTIMES.length - 1]).major);
}

/** Gepinnter pnpm-Aufruf: deklariertes `packageManager`-Feld vor der Lockfile-Ableitung. */
export function pnpmPackageSpecifier(tree: string, nodeMajor?: string): string {
  const declared = declaredPackageManager(tree);
  return declared?.startsWith("pnpm@") ? declared : `pnpm@${resolvePnpmMajor(tree, nodeMajor)}`;
}

export function managerBinary(packageManager: RuntimePackageManager): "pnpm" | "yarn" | "npm" {
  return packageManager === "pnpm" ? "pnpm" : packageManager === "yarn" ? "yarn" : "npm";
}

const hostToolCache = new Map<string, boolean>();
function hasHostTool(name: "mise" | "fnm" | "npx"): boolean {
  const cached = hostToolCache.get(name);
  if (cached !== undefined) return cached;
  const available = spawnSync(name, ["--version"], { stdio: "ignore" }).status === 0;
  hostToolCache.set(name, available);
  return available;
}

function preinstalledRuntimePrefix(
  version: string,
  packageManager: RuntimePackageManager,
): string[] | null {
  const root = process.env.MIGRATION_RUNTIME_ROOT;
  const major = version.match(/^\d+/)?.[0];
  if (!root || !major) return null;
  const binaryRoot = path.join(root, `node-${major}`, "node_modules", ".bin");
  const required = ["node", managerBinary(packageManager)];
  if (!required.every((binary) => fs.existsSync(path.join(binaryRoot, binary)))) {
    throw new Error(
      `Vorinstallierte Node-${major}-Runtime ist unvollständig: ${required.join(", ")}`,
    );
  }
  return ["env", `PATH=${binaryRoot}:${process.env.PATH ?? ""}`];
}

/** Nichtinteraktiver Prefix für historische Node-/Paketmanager-Kombinationen. */
export function nodeManagerPrefix(
  version: string,
  packageManager: RuntimePackageManager,
  tree: string,
): string[] | null {
  const preinstalled = preinstalledRuntimePrefix(version, packageManager);
  if (preinstalled) return preinstalled;
  if (hasHostTool("mise")) return ["mise", "exec", `node@${version}`, "--"];
  if (hasHostTool("fnm")) return ["fnm", "exec", `--using=${version}`];
  if (!hasHostTool("npx")) return null;

  const declaredManager = declaredPackageManager(tree);
  const nodeMajor = Number(version.match(/^\d+/)?.[0] ?? version);
  const compatibleNpm = `npm@${nodeMajor <= 14 ? "6" : nodeMajor === 16 ? "8" : "10"}`;
  const binary = managerBinary(packageManager);
  const managerPackage = isYarnBerry(tree)
    ? "corepack@0.17.0"
    : declaredManager?.startsWith(`${binary}@`)
      ? declaredManager
      : packageManager === "pnpm"
        ? pnpmPackageSpecifier(tree, version)
        : packageManager === "yarn"
          ? "yarn@1.22.22"
          : compatibleNpm;
  const packages =
    managerPackage === compatibleNpm ? [managerPackage] : [managerPackage, compatibleNpm];
  return [
    "npx",
    "-y",
    "-p",
    `node@${version}`,
    ...packages.flatMap((pkg) => ["-p", pkg]),
    "env",
    "-u",
    "npm_config_package",
    "-u",
    "npm_package_json",
    // Das äußere npx trägt sich selbst ein; innere Skripte sollen das gepinnte npm finden.
    ...HOST_NPM_IDENTITY_VARIABLES.flatMap((name) => ["-u", name]),
  ];
}

/** Paketmanagerkommando innerhalb eines bereits gesetzten Node-Prefixes. */
export function managedPackageManagerCommand(
  packageManager: RuntimePackageManager,
  tree: string,
): string[] {
  const binary = managerBinary(packageManager);
  if (binary !== "yarn" || !isYarnBerry(tree)) return [binary];
  const yarnPath = localYarnPath(tree);
  return yarnPath ? ["node", yarnPath] : ["corepack", "yarn"];
}

/** Paketmanager ohne verwaltete Node-Runtime: gepinnte Bezüge über npx bzw. lokalen yarn. */
export function unmanagedPackageManagerCommand(
  packageManager: RuntimePackageManager,
  tree: string,
): string[] {
  if (managerBinary(packageManager) === "npm") return ["npm"];
  const declared = declaredPackageManager(tree);
  if (packageManager === "pnpm") {
    return ["npx", "-y", pnpmPackageSpecifier(tree)];
  }
  const yarnPath = localYarnPath(tree);
  if (yarnPath) return ["node", yarnPath];
  const yarnMajor = declared?.match(/^yarn@(\d+)/)?.[1];
  return isYarnBerry(tree) || (yarnMajor && Number(yarnMajor) >= 2)
    ? ["npx", "-y", "corepack@0.17.0", "yarn"]
    : ["npx", "-y", "yarn@1.22.22"];
}

/** Node-Major der bei der Validation installierten Runtime; ohne verwaltete Runtime die des Hosts. */
export function installedRuntimeNodeMajor(tree: string, packageDir: string): number {
  try {
    const marker = JSON.parse(
      fs.readFileSync(
        path.join(resolvePackageManagerRoot(tree, packageDir), ".vh-installed"),
        "utf8",
      ),
    );
    const major = typeof marker.node === "string" ? marker.node.match(/^node@(\d+)/)?.[1] : null;
    if (major) return Number(major);
  } catch {
    // Ohne Marker läuft der Befehl unter dem Host-Node.
  }
  return Number(process.versions.node.split(".")[0]);
}

/** Liest die bei der Validation tatsächlich installierte Node-Runtime aus dem Worktree. */
export function installedNodeRuntimePrefix(
  tree: string,
  packageDir: string,
  packageManager: RuntimePackageManager,
): string[] {
  const managerRoot = resolvePackageManagerRoot(tree, packageDir);
  let marker: any;
  try {
    marker = JSON.parse(fs.readFileSync(path.join(managerRoot, ".vh-installed"), "utf8"));
  } catch {
    return [];
  }
  const version = typeof marker.node === "string" ? marker.node.match(/^node@([\d.]+)/)?.[1] : null;
  if (!version) return [];
  if (
    !process.env.MIGRATION_RUNTIME_ROOT &&
    version.split(".")[0] === process.versions.node.split(".")[0]
  ) {
    return [];
  }
  const prefix = nodeManagerPrefix(version, packageManager, managerRoot);
  if (!prefix) throw new Error(`Installierte Node-Runtime ${version} kann nicht aktiviert werden.`);
  return prefix;
}
