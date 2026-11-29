/** Gemeinsame Paketmanager-/Runner-Helfer für coverage-verify.ts und deep-check.ts. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

export type Runner = "vitest" | "jest";

function ancestorsUntilGit(start: string): string[] {
  const out: string[] = [];
  let current = path.resolve(start);
  while (true) {
    out.push(current);
    if (fs.existsSync(path.join(current, ".git"))) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return out;
}

function existingBin(repoPath: string, name: string): string | null {
  for (const dir of ancestorsUntilGit(repoPath)) {
    const bin = path.join(dir, "node_modules", ".bin", name);
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

export function installRoot(packagePath: string): string {
  const dirs = ancestorsUntilGit(packagePath);
  return (
    dirs.find(
      (dir) =>
        fs.existsSync(path.join(dir, "pnpm-lock.yaml")) ||
        fs.existsSync(path.join(dir, "yarn.lock")) ||
        fs.existsSync(path.join(dir, "package-lock.json")),
    ) ??
    dirs.find((dir) => fs.existsSync(path.join(dir, ".git"))) ??
    packagePath
  );
}

const COMPAT_NPM_VERSION = "10.9.4";
const YARN_CLASSIC_VERSION = "1.22.22";

function pinnedPackageManager(root: string): {
  name: "pnpm" | "yarn" | "npm";
  version: string;
} | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    const match = String(pkg.packageManager ?? "").match(/^(pnpm|yarn|npm)@(\d+(?:\.\d+){0,2})/);
    if (!match) return null;
    return {
      name: match[1] as "pnpm" | "yarn" | "npm",
      version: match[2],
    };
  } catch {
    return null;
  }
}

function pnpmMajorForLock(root: string): number | null {
  const lockfile = path.join(root, "pnpm-lock.yaml");
  if (!fs.existsSync(lockfile)) return null;
  const lockVersion = fs
    .readFileSync(lockfile, "utf8")
    .match(/^lockfileVersion:\s*['"]?([\d.]+)/m)?.[1];
  if (!lockVersion) return null;
  if (lockVersion === "9.0") return 9;
  if (lockVersion === "6.0") return 8;
  if (lockVersion === "5.4") return 7;
  if (lockVersion.startsWith("5.")) return 6;
  return null;
}

/** Mindest-Major aus einem engines-Bereich; wie bei node zählt die zuerst genannte Zahl. */
function enginesMajor(root: string, tool: "npm" | "pnpm"): number | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    const match = String(pkg.engines?.[tool] ?? "").match(
      /(?:>=?|\^|~)?\s*v?(\d{1,2})(?=[.\s<|x]|$)/,
    );
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

type NodeRequest = { major: number | null; source: string | null };

function workflowFiles(root: string): string[] {
  const dir = path.join(root, ".github", "workflows");
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => /\.ya?ml$/.test(name))
      .sort()
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

function nodeMajorFromValue(raw: string): number | null {
  const value = raw
    .replace(/\s+#.*$/, "")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .trim();
  // Ausdrücke (${{ matrix.node }}) und Aliase (lts/*) nennen keine konkrete Version.
  if (!value || value.includes("${{")) return null;
  const match = value.match(/^v?(\d{1,2})(?:\.|$)/);
  return match ? Number(match[1]) : null;
}

/** Setzt `${{ env.NAME }}` auf den Wert, den der Workflow der Variable zuweist. */
function resolveWorkflowEnv(value: string, lines: string[]): string {
  const reference = /^\s*['"]?\$\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}['"]?\s*$/.exec(value);
  if (!reference) return value;
  const assignment = new RegExp(`^\\s*${reference[1]}\\s*:\\s*(\\S.*)$`);
  for (const line of lines) {
    const match = assignment.exec(line);
    if (match && !match[1].includes("${{")) return match[1];
  }
  return value;
}

/** Konkrete Node-Majors, die die CI des Kandidaten testet (Skalar, Flow-Liste, Matrix-Einträge). */
function ciNodeMajors(root: string): number[] {
  const majors = new Set<number>();
  for (const file of workflowFiles(root)) {
    const lines = readOrEmpty(file).split("\n");
    let matrixIndent: number | null = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === "") continue;
      const indent = line.match(/^\s*/)![0].length;
      if (matrixIndent !== null && indent <= matrixIndent) matrixIndent = null;
      if (/^\s*(?:-\s*)?matrix\s*:/.test(line)) {
        matrixIndent = indent;
        continue;
      }
      const key = line.match(/^\s*(?:-\s*)?(node-version|node)\s*:(.*)$/);
      if (!key) continue;
      // `node:` ist nur in einer Matrix eine Laufzeitangabe, sonst z. B. ein Container-Image.
      if (key[1] === "node" && matrixIndent === null) continue;
      const rest = key[2].trim();
      if (rest.startsWith("[")) {
        for (const part of rest.replace(/^\[/, "").replace(/\]$/, "").split(",")) {
          const major = nodeMajorFromValue(part);
          if (major !== null) majors.add(major);
        }
      } else if (rest !== "") {
        const major = nodeMajorFromValue(resolveWorkflowEnv(rest, lines));
        if (major !== null) majors.add(major);
      } else {
        for (let j = i + 1; j < lines.length; j++) {
          const item = lines[j].match(/^\s*-\s*(.+)$/);
          if (!item) break;
          const major = nodeMajorFromValue(item[1]);
          if (major !== null) majors.add(major);
          i = j;
        }
      }
    }
  }
  return [...majors].sort((a, b) => a - b);
}

/**
 * Die CI-Matrix nennt, was das Repo tatsächlich testet; engines trägt oft nur eine historische
 * Untergrenze, unter der die aktuelle Toolchain nicht mehr startet. Aus der Matrix wählen wir die
 * neueste Version, die auch unsere Laufzeitmatrix (18/20/22/24) kennt.
 */
function ciNodeMajor(root: string): number | null {
  const majors = ciNodeMajors(root);
  if (majors.length === 0) return null;
  const supported = majors.filter((major) => major <= 24);
  return supported.length > 0 ? supported[supported.length - 1] : majors[0];
}

function requestedNode(root: string): NodeRequest {
  for (const file of [".nvmrc", ".node-version"]) {
    const candidate = path.join(root, file);
    if (!fs.existsSync(candidate)) continue;
    const match = fs.readFileSync(candidate, "utf8").match(/(?:^|[^0-9])(\d{1,2})(?:[.\s]|$)/);
    if (match) return { major: Number(match[1]), source: file };
  }
  const ci = ciNodeMajor(root);
  if (ci !== null) return { major: ci, source: "ci-workflow" };
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    const engine = String(pkg.engines?.node ?? "");
    // Bereiche wie ">= 20 <24" nennen zuerst die Untergrenze; sie bestimmt die Laufzeit.
    const match = engine.match(/(?:>=?|\^|~)?\s*v?(\d{1,2})(?=[.\s<|x]|$)/);
    if (match) return { major: Number(match[1]), source: "engines" };
  } catch {
    /* fehlender oder ungültiger Pin -> Paketmanager-Kompatibilität entscheidet */
  }
  return { major: null, source: null };
}

export function requestedNodeMajor(root: string): number | null {
  return requestedNode(root).major;
}

function usesLegacyManager(root: string): boolean {
  try {
    const manager = pinnedPackageManager(root);
    const pnpmMajor =
      manager?.name === "pnpm" ? Number(manager.version.split(".")[0]) : pnpmMajorForLock(root);
    return pnpmMajor !== null && Number.isFinite(pnpmMajor) && pnpmMajor <= 7;
  } catch {
    return false;
  }
}

const runtimeMatrixCache = new Map<string, Map<number, string>>();

function nvmRoot(explicit?: string): string {
  return (
    explicit ?? process.env.MA_NVM_DIR ?? process.env.NVM_DIR ?? path.join(os.homedir(), ".nvm")
  );
}

/** Installierte nvm-Laufzeiten als Major -> bin-Verzeichnis; je Major die höchste Version. */
export function availableNodeRuntimes(root?: string): Map<number, string> {
  const base = nvmRoot(root);
  const cached = runtimeMatrixCache.get(base);
  if (cached) return cached;
  const best = new Map<number, { order: number[]; bin: string }>();
  const versionsDir = path.join(base, "versions", "node");
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(versionsDir, { withFileTypes: true });
  } catch {
    /* kein nvm vorhanden -> Prozess-Default bleibt einzige Laufzeit */
  }
  for (const entry of entries) {
    const parsed = entry.name.match(/^v(\d+)\.(\d+)\.(\d+)$/);
    if (!parsed) continue;
    const bin = path.join(versionsDir, entry.name, "bin");
    if (!fs.existsSync(path.join(bin, "node"))) continue;
    const order = [Number(parsed[2]), Number(parsed[3])];
    const major = Number(parsed[1]);
    const current = best.get(major);
    if (
      !current ||
      current.order[0] < order[0] ||
      (current.order[0] === order[0] && current.order[1] < order[1])
    )
      best.set(major, { order, bin });
  }
  const matrix = new Map([...best].map(([major, { bin }]) => [major, bin]));
  runtimeMatrixCache.set(base, matrix);
  return matrix;
}

/**
 * Wählt die Node-Laufzeit eines Kandidatenrepos aus der installierten Matrix. Ist der
 * gewünschte Major nicht vorhanden, greift der nächsthöhere installierte; sonst der
 * Prozess-Default (`bin: null`).
 */
export function selectNodeRuntime(input: string): {
  major: number | null;
  bin: string | null;
  reason: string;
} {
  const root = installRoot(input);
  const requested = requestedNode(root);
  const legacyManager = usesLegacyManager(root);
  let desired: number | null;
  let reason: string;
  if (requested.major !== null && requested.major <= 18) {
    desired = 18;
    reason = `${requested.source} ${requested.major}`;
    // Der Registry-Abruf von pnpm < 8 bricht unter Node >= 20 ab (ERR_INVALID_THIS beim
    // URLSearchParams-Zugriff). Der Paketmanager-Pin schlägt daher jeden höheren Node-Wunsch.
  } else if (legacyManager) {
    desired = 18;
    reason =
      requested.major !== null
        ? `${requested.source} ${requested.major} -> legacy package manager 18`
        : "legacy package manager";
  } else if (requested.major !== null && requested.major <= 24) {
    desired = requested.major;
    reason = `${requested.source} ${requested.major}`;
  } else if (requested.major !== null) {
    return { major: null, bin: null, reason: `${requested.source} ${requested.major} -> default` };
  } else {
    return { major: null, bin: null, reason: "default" };
  }
  const matrix = availableNodeRuntimes();
  const exact = matrix.get(desired);
  if (exact) return { major: desired, bin: exact, reason };
  const next = [...matrix.keys()].filter((m) => m > desired!).sort((a, b) => a - b)[0];
  if (next === undefined) return { major: null, bin: null, reason: `${reason} -> default` };
  return { major: next, bin: matrix.get(next)!, reason: `${reason} -> ${next}` };
}

/**
 * Kandidatenrepos dürfen eine ältere Node-Laufzeit benötigen als die Thesis-Pipeline selbst.
 * Der Managed Wrapper bleibt auf Node 24; nur Kindprozesse des Quellrepos erhalten diesen PATH.
 */
/**
 * Zeitzone, in der die CI des Kandidaten seine Suite fährt. Manche Suiten prüfen formatierte
 * Datumsausgaben und sind nur unter dieser Zone grün; ohne sie wäre ein Rotlauf unser Artefakt.
 */
export function ciTimezone(repoPath: string): string | null {
  const zone =
    /(?:TZ:\s*['"]?|set-timezone\s+['"]?)((?:[A-Za-z_]+\/[A-Za-z0-9_+-]+)|(?:UTC|GMT)(?:[+-]\d{1,2})?)/;
  for (const file of workflowFiles(installRoot(repoPath))) {
    const match = readOrEmpty(file).match(zone);
    if (match) return match[1];
  }
  return null;
}

export interface RuntimeOptions {
  /** Feste Node-Major-Version (z. B. die der Qualifikation) statt der Ableitung aus dem Repo. */
  nodeMajor?: number | null;
}

/** Installierte Laufzeit zu einer festen Major-Version; ohne Treffer die nächsthöhere. */
export function pinnedNodeRuntime(
  major: number,
  root?: string,
): { major: number | null; bin: string | null } {
  const matrix = availableNodeRuntimes(root);
  const chosen = matrix.has(major)
    ? major
    : [...matrix.keys()].filter((candidate) => candidate > major).sort((a, b) => a - b)[0];
  if (chosen === undefined) return { major: null, bin: null };
  return { major: chosen, bin: matrix.get(chosen) as string };
}

export function repoRuntimeEnv(repoPath: string, runtime: RuntimeOptions = {}): NodeJS.ProcessEnv {
  const pinned = runtime.nodeMajor != null ? pinnedNodeRuntime(runtime.nodeMajor) : null;
  const choice = pinned ?? selectNodeRuntime(repoPath);
  const processMajor = Number(process.versions.node.split(".")[0]);
  const options = (process.env.NODE_OPTIONS?.split(/\s+/) ?? []).filter(
    (o) => o && o !== "--no-experimental-webstorage",
  );
  // Nodes experimentelles WebStorage (default-on ab v25) überschattet das localStorage der
  // Test-Umgebung (happy-dom/jsdom) und liefert ohne --localstorage-file nur undefined. Ältere
  // Laufzeiten kennen das Flag nicht oder brauchen es nicht, dort würde es den Start abbrechen
  // (es kann über das Service-Environment der Kampagne hereingereicht worden sein).
  const needsWebstorageOptOut =
    (choice.bin === null && processMajor >= 25) ||
    (pinned !== null && pinned.major !== null && pinned.major >= 25);
  if (needsWebstorageOptOut) options.push("--no-experimental-webstorage");
  const tz = process.env.TZ ?? ciTimezone(repoPath) ?? undefined;
  return {
    ...process.env,
    ...(tz ? { TZ: tz } : {}),
    // Kandidaten-Repos dürfen nicht durch persönliche npm-Policy-Einstellungen
    // (z. B. ~/.npmrc: allow-scripts=...) kontaminiert werden. Lokale .npmrc-
    // Dateien des Repos bleiben weiterhin aktiv.
    NPM_CONFIG_USERCONFIG: process.platform === "win32" ? "NUL" : "/dev/null",
    // Alte/inkonsistente Peer-Graphen sind ein Setup-Problem des Kandidaten,
    // kein Grund, die reproduzierbare Qualification vor dem Testlauf abzubrechen.
    // Die Einstellung gilt auch für npm-Aufrufe aus Postinstall-Skripten.
    NPM_CONFIG_LEGACY_PEER_DEPS: "true",
    // Repos, die .npmrc auf registry.npmmirror.com pinnen, laufen hier in eine
    // ERR_INVALID_THIS-Endlosschleife (Mirror inkompatibel mit unserer pnpm/Node-
    // Kombination). Env schlägt Projekt-.npmrc; Lockfile-Integrity sichert
    // identische Paketinhalte über die kanonische Registry.
    NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/",
    NODE_OPTIONS: options.join(" ") || undefined,
    PATH: choice.bin ? `${choice.bin}:${process.env.PATH ?? ""}` : process.env.PATH,
  };
}

/**
 * Node kennt bei `spawnSync({ timeout })` nur das direkte Kind; Paketmanager und Test-Runner
 * starten aber eigene Worker, die als Waisen weiterlaufen. `timeout(1)` legt das Kind in eine
 * eigene Prozessgruppe und signalisiert bei Ablauf die gesamte Gruppe (`-k` erzwingt SIGKILL).
 */
export function withGroupTimeout(seconds: number, cmd: string, args: string[]): [string, string[]] {
  return ["timeout", ["-k", "15", String(seconds), cmd, ...args]];
}

/** Exit-Code von timeout(1), wenn die Frist abgelaufen ist. */
export const GROUP_TIMEOUT_EXIT = 124;

function submodulePaths(clone: string): string[] {
  return [...readOrEmpty(path.join(clone, ".gitmodules")).matchAll(/^\s*path\s*=\s*(.+)$/gm)].map(
    (match) => match[1].trim(),
  );
}

/**
 * Ein `--depth=1`-Clone lässt Submodule leer. Repos, deren Test- oder Build-Konfiguration daraus
 * importiert, scheitern dann schon beim Start — das wäre unser Artefakt, kein Repo-Befund. Ein
 * Fehlschlag beim Nachziehen bleibt trotzdem nur eine Warnung.
 */
export function initSubmodules(clone: string): void {
  if (!fs.existsSync(path.join(clone, ".gitmodules"))) return;
  const r = spawnSync(
    "git",
    ["-C", clone, "submodule", "update", "--init", "--depth", "1", "--recursive"],
    { encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 },
  );
  if (r.status !== 0)
    console.error(
      `[submodule] Init fehlgeschlagen (Exit ${r.status}): ${outputTail(r.stdout, r.stderr, 3)}`,
    );
}

/** Submodul-Verzeichnisse eines bestehenden Clones, die noch leer (nicht ausgecheckt) sind. */
export function hasEmptySubmodules(clone: string): boolean {
  return submodulePaths(clone).some((relative) => {
    try {
      return fs.readdirSync(path.join(clone, relative)).length === 0;
    } catch {
      return true;
    }
  });
}

export function detectRunner(repoPath: string): Runner {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoPath, "package.json"), "utf8"));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const declares = (name: Runner) =>
    Boolean(deps[name]) || Object.keys(deps).some((k) => k.startsWith(`@${name}/`));
  if (declares("vitest")) return "vitest";
  if (declares("jest")) return "jest";
  // Ohne eigene Angabe entscheidet, was installiert ist (z. B. Runner nur über ein Wrapper-Paket).
  // Erst danach: im Monorepo liegt im Root oft das Binary des Runners anderer Pakete.
  const hasBin = (n: string) => existingBin(repoPath, n) !== null;
  if (hasBin("vitest")) return "vitest";
  if (hasBin("jest")) return "jest";
  throw new Error("Weder vitest noch jest in package.json gefunden — Runner nicht erkennbar.");
}

/** Paketmanager-Aufruf; `packageManager`-Pin aus package.json wird via npx respektiert
 *  (lokal installierte Versionen können sonst z. B. an settings-only pnpm-workspace.yaml scheitern). */
export function pmCommand(repoPath: string): {
  cmd: string;
  prefix: string[];
  name: "pnpm" | "yarn" | "npm";
  installArgs: string[];
} {
  const root = installRoot(repoPath);
  const pinned = pinnedPackageManager(root);
  if (pinned) {
    const major = Number(pinned.version.split(".")[0]);
    const spec =
      pinned.name === "yarn" && major >= 2
        ? `@yarnpkg/cli-dist@${pinned.version}`
        : `${pinned.name}@${pinned.version}`;
    return {
      cmd: "npx",
      prefix: ["-y", spec],
      name: pinned.name,
      // Yarn 1 bricht bei jeder engines-Abweichung ab, Berry kennt das Flag nicht.
      installArgs:
        pinned.name === "yarn" && major === 1 ? ["install", "--ignore-engines"] : ["install"],
    };
  }
  const workspaceText = readOrEmpty(path.join(root, "pnpm-workspace.yaml")) || null;
  // Eine pnpm-workspace.yaml mit packages:-Liste ist die Workspace-Definition des Repos. npm kennt
  // diese Pakete nicht (kein workspaces-Feld) und installiert deren Abhängigkeiten nicht — auch
  // wenn ein package-lock.json daneben liegt.
  const workspacePackages = workspaceText !== null && /^packages:/m.test(workspaceText);
  const hasPnpmLock = fs.existsSync(path.join(root, "pnpm-lock.yaml"));
  if (hasPnpmLock || workspacePackages) {
    // Lockfile 9.0 teilen sich pnpm 9 und 10; nur pnpm 10 akzeptiert eine pnpm-workspace.yaml
    // ohne packages:-Liste (reine Settings-Datei), pnpm 9 bricht mit
    // ERR_PNPM_INVALID_WORKSPACE_CONFIGURATION ab.
    const lockMajor = pnpmMajorForLock(root) ?? (hasPnpmLock ? 9 : 10);
    const settingsOnlyWorkspace = workspaceText !== null && !workspacePackages;
    // Ein engines.pnpm-Bereich ist die Aussage des Repos selbst und schlägt beide Ableitungen.
    const major =
      enginesMajor(root, "pnpm") ?? (lockMajor === 9 && settingsOnlyWorkspace ? 10 : lockMajor);
    return { cmd: "npx", prefix: ["-y", `pnpm@${major}`], name: "pnpm", installArgs: ["install"] };
  }
  // yarn ggf. nicht lokal installiert -> via npx (classic; Berry-Repos pinnen packageManager)
  if (fs.existsSync(path.join(root, "yarn.lock")))
    return {
      cmd: "npx",
      prefix: ["-y", `yarn@${YARN_CLASSIC_VERSION}`],
      name: "yarn",
      installArgs: ["install", "--ignore-engines"],
    };
  // npm 11 führt eine hostweite allow-scripts-Policy in Projektinstallationen ein. Historische
  // Kandidaten ohne packageManager-Pin laufen deshalb reproduzierbar mit dem kompatiblen npm 10.
  // Verlangt das Repo selbst npm 11+, wäre die Kompatibilitätsversion ein EBADENGINE-Abbruch.
  const npmMajor = enginesMajor(root, "npm");
  const spec =
    npmMajor !== null && npmMajor >= 11 ? `npm@${npmMajor}` : `npm@${COMPAT_NPM_VERSION}`;
  return { cmd: "npx", prefix: ["-y", spec], name: "npm", installArgs: ["install"] };
}

/** Letzte nicht-leere Zeilen aus stderr+stdout (stderr zuerst) für Fehlermeldungen. */
export function outputTail(
  stdout: string | null | undefined,
  stderr: string | null | undefined,
  lines = 25,
  maxChars = 3000,
): string {
  const all = [...(stderr ?? "").split("\n"), ...(stdout ?? "").split("\n")]
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "");
  const tail = all.slice(-lines).join("\n");
  return tail.length > maxChars ? tail.slice(tail.length - maxChars) : tail;
}

function forwardOutput(
  r: { stdout?: string | null; stderr?: string | null },
  failed: boolean,
): void {
  if (r.stderr) console.error(r.stderr.trimEnd());
  if (failed && r.stdout) console.error(r.stdout.trimEnd());
}

export function ensureInstalled(repoPath: string, runtime: RuntimeOptions = {}) {
  const root = installRoot(repoPath);
  if (fs.existsSync(path.join(root, "node_modules"))) return;
  const pm = pmCommand(root);
  console.error(`[install] ${[pm.cmd, ...pm.prefix, ...pm.installArgs].join(" ")} ...`);
  const [cmd, args] = withGroupTimeout(600, pm.cmd, [...pm.prefix, ...pm.installArgs]);
  const r = spawnSync(cmd, args, {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 660_000,
    env: repoRuntimeEnv(root, runtime),
  });
  forwardOutput(r, r.status !== 0);
  if (r.status !== 0)
    throw new Error(
      `${pm.name} install fehlgeschlagen (Exit ${r.status})` +
        (r.status === GROUP_TIMEOUT_EXIT ? " — Timeout (Prozessgruppe beendet)" : "") +
        `\n${outputTail(r.stdout, r.stderr)}`,
    );
}

/** Vitest braucht ein Coverage-Provider-Paket; falls keins installiert ist, nachinstallieren. */
export function ensureVitestProvider(repoPath: string): "v8" | "istanbul" | null {
  for (const dir of ancestorsUntilGit(repoPath)) {
    const nm = path.join(dir, "node_modules", "@vitest");
    if (fs.existsSync(path.join(nm, "coverage-v8"))) return "v8";
    if (fs.existsSync(path.join(nm, "coverage-istanbul"))) return "istanbul";
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(repoPath, "package.json"), "utf8"));
  const vitestVersion = (pkg.devDependencies?.vitest ?? pkg.dependencies?.vitest ?? "").replace(
    /^[\^~]/,
    "",
  );
  const major = vitestVersion.split(".")[0] || "latest";
  const spec = `@vitest/coverage-v8@${major === "latest" ? "latest" : `^${major}`}`;
  const root = installRoot(repoPath);
  const pm = pmCommand(root);
  const args = [
    ...pm.prefix,
    ...(pm.name === "npm" ? ["install", "-D", "--no-save", spec] : ["add", "-D", spec]),
  ];
  console.error(`[install] Coverage-Provider fehlt — ${[pm.cmd, ...args].join(" ")} ...`);
  const [wrappedCmd, wrappedArgs] = withGroupTimeout(300, pm.cmd, args);
  const r = spawnSync(wrappedCmd, wrappedArgs, {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 330_000,
    env: repoRuntimeEnv(root),
  });
  forwardOutput(r, r.status !== 0);
  if (r.status !== 0) {
    console.error(
      `[install] Provider-Installation fehlgeschlagen (Exit ${r.status})` +
        (r.status === GROUP_TIMEOUT_EXIT ? " — Timeout (Prozessgruppe beendet)" : "") +
        `\n${outputTail(r.stdout, r.stderr)}`,
    );
    return null;
  }
  return "v8";
}

export function localBin(repoPath: string, name: string): { cmd: string; prefix: string[] } {
  const bin = existingBin(repoPath, name);
  if (bin) return { cmd: bin, prefix: [] };
  return { cmd: "npx", prefix: [name] };
}

const RUNNER_CONFIG_EXTENSIONS = ["js", "cjs", "mjs", "ts", "mts", "cts"];
const RUNNER_CONFIG_BASES = ["vitest.config", "vitest.workspace", "jest.config"];

const E2E_TOOLS = /playwright|cypress/;
const FOREIGN_RUNNERS = /\b(?:ava|mocha|jasmine|karma|tap|uvu)\b/;

/**
 * Ein Skript, das nur einen anderen Runner startet (E2E-Werkzeug, ava, mocha), führt die
 * jest-/vitest-Suite nicht aus und begründet weder Lauf-Verzeichnis noch Aufruf.
 */
export function isUnitTestScript(script: unknown): script is string {
  if (typeof script !== "string" || E2E_TOOLS.test(script)) return false;
  return /\b(?:jest|vitest)\b/.test(script) || !FOREIGN_RUNNERS.test(script);
}

function hasTestScript(dir: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const scripts = pkg.scripts ?? {};
    return ["test:unit", "test"].some((name) => isUnitTestScript(scripts[name]));
  } catch {
    return false;
  }
}

/** Vorhandene Vitest-/Vite-Konfigurationsdateien eines Verzeichnisses. */
export function vitestConfigFiles(dir: string): string[] {
  const out: string[] = [];
  for (const base of ["vitest.config", "vitest.workspace", "vite.config"]) {
    for (const ext of RUNNER_CONFIG_EXTENSIONS) {
      const file = path.join(dir, `${base}.${ext}`);
      if (fs.existsSync(file)) out.push(file);
    }
  }
  return out;
}

function readOrEmpty(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/**
 * Das Install-Root beansprucht die Pakete als eigene Vitest-Projekte (projects:/workspace: oder
 * vitest.workspace.*). Dann trägt die Paket-Config allein nicht — sie wird vom Root eingebunden.
 */
function rootOwnsProjects(root: string): boolean {
  for (const file of vitestConfigFiles(root)) {
    const name = path.basename(file);
    const text = readOrEmpty(file);
    if (name.startsWith("vitest.workspace.")) return true;
    if (name.startsWith("vite.config.") && !/\btest\s*:/.test(text)) continue;
    if (/\b(projects|workspace)\s*:/.test(text)) return true;
  }
  return false;
}

/**
 * Vitest-Projekte im Browser-Mode brauchen einen echten Browser (Playwright/WebDriver) — wie
 * E2E-Specs sind sie hier nicht ausführbar und werden per `--project=!<name>` ausgeschlossen.
 */
export function browserProjectExclusions(cwd: string): string[] {
  const names = new Set<string>();
  for (const file of vitestConfigFiles(cwd)) {
    const text = readOrEmpty(file);
    if (!text.includes("@vitest/browser")) continue;
    for (const match of text.matchAll(/name:\s*['"]([^'"]+)['"]/g)) {
      // Nur der eigene Block zählt: ein Projekt vor dem Browser-Projekt hat selbst keinen
      // Browser-Mode, auch wenn `browser:` wenige Zeilen später folgt.
      const block = enclosingBlock(text, match.index ?? 0);
      if (/\bbrowser\s*:/.test(block)) names.add(match[1]);
    }
    if (/name:\s*['"]browser['"]/.test(text)) names.add("browser");
  }
  return [...names].sort();
}

/** Text des innersten `{ … }`-Blocks um die Position; Klammern in Strings sind hier unerheblich. */
function enclosingBlock(text: string, index: number): string {
  let depth = 0;
  let start = 0;
  for (let i = index - 1; i >= 0; i--) {
    if (text[i] === "}") depth++;
    else if (text[i] === "{") {
      if (depth === 0) {
        start = i;
        break;
      }
      depth--;
    }
  }
  depth = 0;
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      if (depth === 0) return text.slice(start, i + 1);
      depth--;
    }
  }
  return text.slice(start);
}

function hasRunnerConfig(dir: string): boolean {
  for (const base of RUNNER_CONFIG_BASES) {
    if (base === "jest.config" && fs.existsSync(path.join(dir, "jest.config.json"))) return true;
    for (const ext of RUNNER_CONFIG_EXTENSIONS) {
      if (fs.existsSync(path.join(dir, `${base}.${ext}`))) return true;
    }
  }
  for (const ext of RUNNER_CONFIG_EXTENSIONS) {
    const file = path.join(dir, `vite.config.${ext}`);
    if (!fs.existsSync(file)) continue;
    try {
      if (/\btest\s*:/.test(fs.readFileSync(file, "utf8"))) return true;
    } catch {
      /* unlesbare Config zählt nicht als Runner-Konfiguration */
    }
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    if (pkg.jest) return true;
  } catch {
    /* kein/ungültiges package.json -> keine Aussage */
  }
  return false;
}

export interface TestRunLocation {
  cwd: string;
  scope: "package" | "workspace-root";
  /** relativer Paketpfad (POSIX) für die Pfadfilterung bei workspace-root, sonst null */
  pathFilter: string | null;
  reason: string;
}

/**
 * Monorepo-Pakete ohne eigenes Test-Script und ohne eigene Runner-Konfiguration müssen aus dem
 * Workspace-Root heraus laufen — sonst greifen dessen globals/environment/Aliase nicht und die
 * Suite scheitert an der Umgebung statt am Repo.
 */
export function testRunLocation(packagePath: string): TestRunLocation {
  const pkgDir = path.resolve(packagePath);
  if (hasTestScript(pkgDir))
    return { cwd: pkgDir, scope: "package", pathFilter: null, reason: "eigenes Test-Script" };
  const root = installRoot(pkgDir);
  if (hasRunnerConfig(pkgDir) && !(root !== pkgDir && rootOwnsProjects(root)))
    return {
      cwd: pkgDir,
      scope: "package",
      pathFilter: null,
      reason: "eigene Runner-Konfiguration",
    };
  if (root !== pkgDir && (hasRunnerConfig(root) || hasTestScript(root)))
    return {
      cwd: root,
      scope: "workspace-root",
      pathFilter: path.relative(root, pkgDir).split(path.sep).join("/"),
      reason: rootOwnsProjects(root)
        ? "Root-Workspace beansprucht das Paket als Vitest-Projekt"
        : "Paket ohne eigene Runner-Konfiguration, Root-Konfiguration vorhanden",
    };
  // Paket mit eigener Lockdatei, dessen Tests die Konfiguration eines übergeordneten Verzeichnisses
  // fährt (kein Workspace-Mitglied): ohne sie liefe der Runner mit Standardwerten.
  const outer = ancestorsUntilGit(pkgDir)
    .slice(1)
    .find((dir) => dir !== root && hasRunnerConfig(dir));
  if (outer)
    return {
      cwd: outer,
      scope: "workspace-root",
      pathFilter: path.relative(outer, pkgDir).split(path.sep).join("/"),
      reason: "Paket ohne eigene Runner-Konfiguration, Konfiguration im übergeordneten Verzeichnis",
    };
  return {
    cwd: pkgDir,
    scope: "package",
    pathFilter: null,
    reason: "kein Test-Script, keine Runner-Konfiguration; Runner direkt im Paket",
  };
}
